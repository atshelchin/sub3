//! `GET /v1/x402/{handle}/{product}/{item}?user=0x…[&units=1][&refund=0x…]`: buying an item with x402, for a client
//! that only signs. The same things `/checkout` sells, for the same price, recorded by the same contract.
//!
//! - Without a payment the answer is 402 with the payment requirements: the item's price in the stablecoin, to the
//!   deposit address of an order quoted for `user` (Sub3Router: every order has its own address, derived from all
//!   of it).
//! - With a payment (`PAYMENT-SIGNATURE`: the order and an EIP-3009 transfer signed by the payer) the relayer
//!   submits it to the router, which buys the order from Sub3Checkout in the same transaction, and the answer is
//!   200 with the receipt. A payment that cannot be settled is answered 402 with why and a fresh quote.
//!
//! - Where the network lists `sources`, the same order can be paid with USDC on another network
//!   (`settle_from`): the payer signs a transfer there, to a deposit address of the Sub3Portal on that network.
//!   The relayer submits it there, the money is burned and, once Circle attests it (CCTP), minted to the order's
//!   deposit address here, where the order is completed. Every step is found again from the chains, so the same
//!   payment sent again continues where an earlier request stopped.
//!
//! Nothing is stored: the order travels in the requirements and comes back with the payment. The relayer's key
//! (the secret `RELAYER_KEY`) only pays for gas; what a payment buys, for whom, and where a refund goes are fixed
//! by the address the payer signed, so the relayer can submit a payment or not, and nothing else.

use alloy_primitives::{Address, B256, U256};
use alloy_sol_types::{SolCall, SolError, SolEvent, SolValue, eip712_domain};
use futures_util::future::{Either, join, join_all, join3, select};
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};
use worker::{Request, Response, Url};

use super::abi::{Call3, IMessageTransmitter, IMulticall3, IToken, Result3, Sub3Checkout, Sub3Portal, Sub3Router};
use super::chains::{self, Cctp, Network, Outcome, Source};
use super::{ApiError, ProductData, Scope, cctp, decode, encode, logic, query, required_address, x402};

/// How often Circle is asked for an attestation, and for how long before the answer is "on its way".
const ATTESTATION_POLL_MS: u64 = 500;
const ATTESTATION_WAIT_MS: u64 = 40_000;

/// How often a transaction's receipt is asked for, and for how long before the answer is "not confirmed yet".
const RECEIPT_POLL_MS: u64 = 400;
const RECEIPT_WAIT_MS: u64 = 30_000;
/// How often a transaction is signed again when another of the relayer's took its nonce first.
const SEND_ATTEMPTS: u64 = 8;
/// How many more times a receipt is asked for once the transaction's nonce is seen used without it.
const DISPLACED_POLLS: u32 = 8;

// The hosted checkout waits 20 seconds for the whole quote. A source can have
// several slow RPCs, retried more than once. Keep their combined waits inside
// that budget, especially when the payer has already chosen a different chain.
fn quote_budget_ms(prefer: Option<u64>, id: u64) -> u64 {
    if prefer.is_some_and(|selected| selected != id) { 2_000 } else { 10_000 }
}

/// Bound reads only. Never abandon a transaction to race a timeout.
async fn before_deadline<T>(read: impl Future<Output = T>, timeout: impl Future<Output = ()>) -> Option<T> {
    match select(std::pin::pin!(read), std::pin::pin!(timeout)).await {
        Either::Left((value, _)) => Some(value),
        Either::Right(_) => None,
    }
}

const TIER: u8 = 1;
const LIFETIME: u8 = 2;

/// What a request asks to buy, read from the chain.
struct Purchase {
    network: Network,
    router: Address,
    product: ProductData,
    item_id: B256,
    item: Sub3Checkout::Item,
    user: Address,
    refund_to: Address,
    units: u16,
    /// The URL the purchase is at: the x402 resource.
    resource: String,
    /// Where money from other networks arrives, and the networks it can be paid on.
    crossing: Option<Cctp>,
    sources: Vec<(Source, Network)>,
    /// The network the caller wants to pay on (`network=`): offered first.
    prefer: Option<u64>,
    /// The wallet that submits payments and is paid the relay fee of those made on another network.
    relayer: Address,
    /// Where the payments the relayer sends a transaction for are counted (`guard`), and whether this one was.
    env: worker::Env,
    scope: &'static str,
    counted: std::cell::Cell<bool>,
}

/// Asked before the first transaction a request makes the relayer send: 429 when the relayer has sent for as
/// many payments this minute as it does for everyone together. Payments that fail a check never get here, so
/// they cannot keep others out. Money already on its way from another network is not held up by this.
async fn may_spend(p: &Purchase) -> Result<(), ApiError> {
    if p.counted.get() {
        return Ok(());
    }
    if !crate::guard::spending_allowed(&p.env, p.scope).await {
        return Err(ApiError::rate_limited());
    }
    p.counted.set(true);
    Ok(())
}

fn source_networks(env: &Scope<'_>, network: &Network) -> (Option<Cctp>, Vec<(Source, Network)>) {
    let crossing = network.cctp.clone();
    let sources = match crossing {
        Some(_) => network.sources.iter().map(|s| (s.clone(), chains::source_network(env, network, s))).collect(),
        None => Vec::new(),
    };
    (crossing, sources)
}

fn parse_prefer(url: &Url, network_id: u64, sources: &[(Source, Network)]) -> Result<Option<u64>, ApiError> {
    match query(url, "network") {
        None => Ok(None),
        Some(text) => text
            .strip_prefix("eip155:")
            .unwrap_or(&text)
            .parse::<u64>()
            .ok()
            .filter(|id| *id == network_id || sources.iter().any(|(s, _)| s.id == *id))
            .map(Some)
            .ok_or_else(|| ApiError::bad_request("network must be the chain id of a network this item can be paid on")),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FundPurpose {
    Register,
    Gas,
}

fn parse_fund_purpose(value: Option<&str>) -> Result<FundPurpose, ApiError> {
    match value {
        None | Some("register") => Ok(FundPurpose::Register),
        Some("gas") => Ok(FundPurpose::Gas),
        Some(_) => Err(ApiError::bad_request("purpose must be register or gas")),
    }
}

/// `GET /v1/x402/fund?user=0x…[&network=<chainId>][&purpose=register|gas]`: carries enough USDC (`merchantFee() + $1`
/// gas buffer by default, or `$1` when `purpose=gas`) from a configured source network to `user`'s own address on Arc
/// via Sub3Portal + CCTP, so a merchant can register or refill transaction gas without bridging manually.
pub async fn fund(req: &Request, env: &Scope<'_>, url: &Url) -> Result<Response, ApiError> {
    let network = chains::load(env)?;
    let not_offered = || ApiError::not_found("cross-chain funding is not offered in this environment");
    let key = env.secret("RELAYER_KEY").map_err(|_| not_offered())?;
    let (crossing, sources) = source_networks(env, &network);
    let crossing = crossing.ok_or_else(not_offered)?;
    if sources.is_empty() {
        return Err(not_offered());
    }
    let user = required_address(url, "user")?;
    if user.is_zero() {
        return Err(ApiError::bad_request("user must not be the zero address"));
    }
    let purpose = parse_fund_purpose(query(url, "purpose").as_deref())?;
    let prefer = parse_prefer(url, network.id, &sources)?;
    let relayer = x402::relayer_address(&key).ok_or_else(|| ApiError::internal("RELAYER_KEY is invalid"))?;
    let _contract = network.contract()?;
    let gas_buffer = 10u128.checked_pow(u32::from(network.decimals)).ok_or_else(super::unexpected)?;
    let merchant_fee: u128 = match purpose {
        FundPurpose::Register => {
            let fee_data = chains::calls(&network, &[encode(Sub3Checkout::merchantFeeCall {})]).await?;
            decode::<Sub3Checkout::merchantFeeCall>(&fee_data[0])?.to()
        }
        FundPurpose::Gas => 0,
    };
    let target_amount = merchant_fee.checked_add(gas_buffer).ok_or_else(super::unexpected)?;
    let resource = url.to_string();

    match req.headers().get(x402::PAYMENT_SIGNATURE)? {
        None => {
            fund_quote(
                &network,
                &crossing,
                &sources,
                prefer,
                relayer,
                user,
                merchant_fee,
                gas_buffer,
                target_amount,
                purpose,
                &resource,
                None,
            )
            .await
        }
        Some(header) => {
            let address = req.headers().get("CF-Connecting-IP")?.unwrap_or_default();
            if !crate::guard::payment_allowed(env.env(), env.base(), &address).await {
                return Err(ApiError::rate_limited());
            }
            fund_settle(
                env,
                &key,
                &network,
                &crossing,
                &sources,
                prefer,
                relayer,
                user,
                merchant_fee,
                gas_buffer,
                target_amount,
                purpose,
                &resource,
                &header,
            )
            .await
        }
    }
}

pub async fn purchase(
    req: &Request,
    env: &Scope<'_>,
    url: &Url,
    handle: &str,
    product_key: &str,
    item: &str,
) -> Result<Response, ApiError> {
    let network = chains::load(env)?;
    // Offered where both are configured: the router that buys, and the key that pays the gas.
    let not_offered = || ApiError::not_found("x402 purchases are not offered in this environment");
    let router = network.router.ok_or_else(not_offered)?;
    let key = env.secret("RELAYER_KEY").map_err(|_| not_offered())?;
    let product_id = logic::product_from_parts(handle, product_key)?;
    let item_id = logic::parse_item(item)?;
    let user = required_address(url, "user")?;
    let refund_to = match query(url, "refund") {
        None => user,
        Some(text) => logic::address(&text).ok_or_else(|| ApiError::bad_request("refund must be an address"))?,
    };
    if user.is_zero() || refund_to.is_zero() {
        return Err(ApiError::bad_request("user and refund must not be the zero address"));
    }
    let product = super::read_product(&network, product_id, "latest").await?;
    let item = product.item(item_id).ok_or_else(ApiError::unknown_item)?.clone();
    let units = match query(url, "units") {
        _ if item.kind == LIFETIME => 1,
        None => 1,
        Some(text) => text
            .parse::<u16>()
            .ok()
            .filter(|units| (1..=logic::MAX_UNITS).contains(units))
            .ok_or_else(|| ApiError::bad_request("units must be 1 to 120"))?,
    };
    let (crossing, sources) = source_networks(env, &network);
    let prefer = parse_prefer(url, network.id, &sources)?;
    let resource = url.to_string();
    let purchase = Purchase {
        network,
        router,
        product,
        item_id,
        item,
        user,
        refund_to,
        units,
        resource,
        crossing,
        sources,
        prefer,
        relayer: x402::relayer_address(&key).ok_or_else(|| ApiError::internal("RELAYER_KEY is invalid"))?,
        env: env.env().clone(),
        scope: env.base(),
        counted: std::cell::Cell::new(false),
    };
    match req.headers().get(x402::PAYMENT_SIGNATURE)? {
        None => quote(&purchase, None).await,
        Some(header) => {
            // A submitted payment can cost the relayer a transaction: these are counted exactly (`guard`), per
            // address here, and in all once one has passed every check (`may_spend`). Sending the same payment
            // again later is always safe.
            let address = req.headers().get("CF-Connecting-IP")?.unwrap_or_default();
            if !crate::guard::payment_allowed(env.env(), env.base(), &address).await {
                return Err(ApiError::rate_limited());
            }
            settle(&key, &purchase, &header).await
        }
    }
}

/// 402 with the payment requirements for a new order, or 409 when the item cannot be bought for this user at all.
/// `refused` is why the payment this answers was not settled.
async fn quote(p: &Purchase, refused: Option<(&'static str, &str)>) -> Result<Response, ApiError> {
    quote_refunding(p, p.refund_to, refused).await
}

/// Whether Sub3Checkout would sell the item to the user as things stand: 409 with the reason when it would not.
async fn buyable(p: &Purchase) -> Result<(), ApiError> {
    if !p.item.active {
        return Err(ApiError::conflict("item_inactive", "the item is not sold at the moment"));
    }
    let state = match p.item.kind {
        TIER => encode(Sub3Checkout::membershipOfCall { productId: p.product.id, user: p.user }),
        _ => encode(Sub3Checkout::ownsLifetimeCall { productId: p.product.id, itemId: p.item_id, user: p.user }),
    };
    let state = chains::calls(&p.network, &[state]).await?;
    match p.item.kind {
        TIER => {
            let membership = decode::<Sub3Checkout::membershipOfCall>(&state[0])?;
            if membership.active && membership.m.tierId != p.item_id {
                return Err(ApiError::conflict(
                    "tier_mismatch",
                    "the user holds another tier of this product: another tier is bought after it ends, and an upgrade is the member's own transaction (the hosted checkout page)",
                ));
            }
        }
        LIFETIME if decode::<Sub3Checkout::ownsLifetimeCall>(&state[0])? => {
            return Err(ApiError::conflict("already_owned", "the user already owns this item"));
        }
        _ => {}
    }
    Ok(())
}

/// As `quote`, for an order that refunds to `refund_to`.
async fn quote_refunding(
    p: &Purchase,
    refund_to: Address,
    refused: Option<(&'static str, &str)>,
) -> Result<Response, ApiError> {
    // What Sub3Checkout would refuse is said before anyone pays, not after.
    buyable(p).await?;
    let order = x402::Order {
        kind: p.item.kind,
        product_id: p.product.id,
        item_id: p.item_id,
        units: p.units,
        beneficiary: p.user,
        expected_price: p.item.price.to_string(),
        expected_credits: p.item.credits.to_string(),
        refund_to,
        salt: random_salt()?,
    };
    let contract_order = order.to_contract().ok_or_else(super::unexpected)?;
    let deposit_call = encode(Sub3Router::depositAddressOfCall { order: contract_order.clone() });
    let (deposit, domain) = join(
        chains::calls_to(&p.network, p.router, &[deposit_call]),
        chains::calls_to(&p.network, p.network.token, &[encode(IToken::nameCall {}), encode(IToken::versionCall {})]),
    )
    .await;
    let pay_to = decode::<Sub3Router::depositAddressOfCall>(&deposit?[0])?;
    let domain = domain?;
    let token_name = decode::<IToken::nameCall>(&domain[0])?;
    let token_version = decode::<IToken::versionCall>(&domain[1])?;
    let price = logic::quote(p.item.kind, p.item.price.to(), p.units, p.network.decimals)?;

    let description = match p.item.kind {
        LIFETIME => format!("{} of {}, for {}", p.item.key, p.product.name(), p.user),
        _ => format!("{} × {} of {}, for {}", p.units, p.item.key, p.product.name(), p.user),
    };
    // The same order can be paid on other networks, where they can be reached right now.
    let memo_hash = x402::order_id(&contract_order);
    let crossings: Vec<SourceOffer> = join_all(p.sources.iter().map(|(source, on)| {
        let transfer = cctp::Transfer {
            recipient: pay_to,
            fee_rate: 0,
            refund_to,
            memo_hash,
            relay_to: p.relayer,
            relay_fee: source.relay_fee.to_string(),
        };
        source_offer(p, source, on, transfer, price.total)
    }))
    .await
    .into_iter()
    .flatten()
    .collect();
    let mut offers = vec![x402::Offer {
        chain_id: p.network.id,
        token: p.network.token,
        token_name: &token_name,
        token_version: &token_version,
        amount: price.total,
        pay_to,
        transfer: None,
    }];
    offers.extend(crossings.iter().map(|c| x402::Offer {
        chain_id: c.chain_id,
        token: c.token,
        token_name: &c.token_name,
        token_version: &c.token_version,
        amount: c.amount,
        pay_to: c.pay_to,
        transfer: Some(&c.transfer),
    }));
    // Clients pay the first option they can: the network the caller asked for goes first.
    offers.sort_by_key(|offer| Some(offer.chain_id) != p.prefer);
    let required = x402::payment_required(&x402::Requirements {
        resource: &p.resource,
        description: &description,
        order: &order,
        offers: &offers,
        error: refused.map(|(code, _)| code),
    });
    // The body says the same as the header, with the error in this API's shape, for readers that are not x402
    // clients.
    let mut body = required.clone();
    let (code, message) = refused.unwrap_or(("payment_required", "pay the amount in `accepts` to buy this item"));
    body["error"] = json!(message);
    body["code"] = json!(code);
    let mut response = super::json_response(&body, 402);
    let headers = response.headers_mut();
    headers.set(x402::PAYMENT_REQUIRED, &x402::header_value(&required))?;
    headers.set("Cache-Control", "no-store")?;
    Ok(response)
}

/// A way to pay an order on another network.
struct SourceOffer {
    chain_id: u64,
    token: Address,
    token_name: String,
    token_version: String,
    /// The order's total and the charge for the crossing (the relay fee and CCTP's allowance), in whole cents.
    amount: u128,
    pay_to: Address,
    transfer: cctp::Transfer,
}

/// Only advertise a name and version which reproduce the token's on-chain signing
/// domain. USDC's ERC-20 display name can differ from the name used for EIP-3009.
/// The separator also binds a response to the requested chain and token.
fn signing_name(chain: u64, token: Address, name: &str, version: &str, separator: B256) -> Result<String, ApiError> {
    for candidate in [name, "USD Coin", "USDC"] {
        let domain = eip712_domain! {
            name: candidate.to_owned(),
            version: version.to_owned(),
            chain_id: chain,
            verifying_contract: token,
        };
        if domain.separator() == separator {
            return Ok(candidate.to_owned());
        }
    }
    Err(ApiError::unavailable("could not verify the source token's signing domain"))
}

/// What carrying `total` takes on `source`: shared by order purchases and direct Arc wallet funding.
async fn offer_for_source(
    crossing: Option<&Cctp>,
    decimals: u8,
    prefer: Option<u64>,
    source: &Source,
    on: &Network,
    mut transfer: cctp::Transfer,
    total: u128,
) -> Option<SourceOffer> {
    let crossing = crossing?;
    let offer = async {
        let fees = format!("{}/v2/burn/USDC/fees/{}/{}", crossing.api, source.domain, crossing.domain);
        let (status, fees) = chains::get_json(&fees).await?;
        let no_fast_transfer = || ApiError::unavailable("no fast transfer");
        if status != 200 {
            return Err(no_fast_transfer());
        }
        let fee = fees.as_ref().and_then(cctp::fast_fee).ok_or_else(no_fast_transfer)?;
        transfer.fee_rate = cctp::fee_rate(fee).ok_or_else(no_fast_transfer)?;
        // What the payer is charged for the crossing is in whole cents; of it the relayer is paid what CCTP's
        // allowance leaves.
        let (amount, relay_fee) =
            cctp::crossing_charge(total, transfer.fee_rate, u128::from(source.relay_fee), decimals)
                .ok_or_else(super::unexpected)?;
        transfer.relay_fee = relay_fee.to_string();
        let on_chain = transfer.to_contract().ok_or_else(super::unexpected)?;
        // One request to the source network: public endpoints are quick to limit.
        let read = chains::multicall(
            on,
            &[
                (source.portal, encode(Sub3Portal::depositAddressOfCall { transfer: on_chain })),
                (source.token, encode(IToken::nameCall {})),
                (source.token, encode(IToken::versionCall {})),
                (source.token, encode(IToken::DOMAIN_SEPARATORCall {})),
            ],
        )
        .await?;
        let token_version = decode::<IToken::versionCall>(&read[2])?;
        let token_name = signing_name(
            source.id,
            source.token,
            &decode::<IToken::nameCall>(&read[1])?,
            &token_version,
            decode::<IToken::DOMAIN_SEPARATORCall>(&read[3])?,
        )?;
        Ok::<_, ApiError>(SourceOffer {
            chain_id: source.id,
            token: source.token,
            token_name,
            token_version,
            amount,
            pay_to: decode::<Sub3Portal::depositAddressOfCall>(&read[0])?,
            transfer,
        })
    };
    let deadline = chains::sleep_ms(quote_budget_ms(prefer, source.id));
    match before_deadline(offer, deadline).await {
        Some(Ok(offer)) => Some(offer),
        Some(Err(error)) => {
            worker::console_warn!("paying from chain {} is not offered now: {}", source.id, error.message);
            None
        }
        None => None,
    }
}

async fn source_offer(
    p: &Purchase,
    source: &Source,
    on: &Network,
    transfer: cctp::Transfer,
    total: u128,
) -> Option<SourceOffer> {
    offer_for_source(p.crossing.as_ref(), p.network.decimals, p.prefer, source, on, transfer, total).await
}

async fn settle(key: &str, p: &Purchase, header: &str) -> Result<Response, ApiError> {
    let mut offered = vec![(p.network.id, p.network.token)];
    offered.extend(p.sources.iter().map(|(source, _)| (source.id, source.token)));
    let payment = match x402::parse_payment(header, &offered) {
        Ok(payment) => payment,
        Err(x402::Malformed::Encoding) => {
            return Err(ApiError::bad_request("the PAYMENT-SIGNATURE header is not an x402 payment"));
        }
        Err(x402::Malformed::Unsupported) => {
            let why = "the payment is for another x402 version, scheme, network or token than this quote";
            return quote(p, Some(("unsupported_payment", why))).await;
        }
    };
    let Some(order) = payment.order.to_contract() else {
        return Err(ApiError::bad_request("the payment's order is malformed"));
    };
    // The order must be one this URL sells: the same item and units for the same user. Its price is the
    // contract's to check, and its refund address the payer's to choose.
    if order.productId != p.product.id
        || order.itemId != p.item_id
        || order.kind != p.item.kind
        || order.beneficiary != p.user
        || (p.item.kind != LIFETIME && order.units != p.units)
    {
        return quote(p, Some(("order_mismatch", "the payment is for another order than this URL's"))).await;
    }
    // An order is refunded when it cannot be bought at the moment it is tried, and once a signed transfer is
    // public anyone can choose that moment (Sub3Router). So a refund must go back to whoever pays: a payment for an
    // order that refunds to someone else is never submitted, and the answer quotes one that refunds to the payer.
    let crossing_refund = payment.transfer.as_ref().map(|transfer| transfer.refund_to);
    if order.refundTo != payment.from || crossing_refund.is_some_and(|refund| refund != payment.from) {
        let why = "the order refunds to another address than the one paying; pay the order quoted here, which refunds to the payer (or ask with refund=<the paying address>)";
        return quote_refunding(p, payment.from, Some(("refund_mismatch", why))).await;
    }
    if let Some((source, on)) = p.sources.iter().find(|(source, _)| source.id == payment.chain_id) {
        return settle_from(key, p, source, on, &payment, order).await;
    }
    let order_id = x402::order_id(&order);
    let receipt_call = encode(Sub3Checkout::orderOfCall { payer: p.router, orderId: order_id });
    let (deposit, receipt) = join(
        chains::calls_to(&p.network, p.router, &[encode(Sub3Router::depositAddressOfCall { order: order.clone() })]),
        chains::calls(&p.network, std::slice::from_ref(&receipt_call)),
    )
    .await;
    if decode::<Sub3Router::depositAddressOfCall>(&deposit?[0])? != payment.to {
        return quote(p, Some(("invalid_payment", "the signed transfer is not to this order's deposit address"))).await;
    }
    // The same payment sent again: the order is paid, and this is its receipt.
    let receipt = decode::<Sub3Checkout::orderOfCall>(&receipt?[0])?;
    if !receipt.paidAt.is_zero() {
        return paid(p, order_id, &receipt, payment.from, None, None).await;
    }

    let relayer = x402::relayer_address(key).ok_or_else(|| ApiError::internal("RELAYER_KEY is invalid"))?;
    let Some(signature) = x402::unwrap_signature(&payment.signature) else {
        return quote(p, Some(("invalid_payment", "the signature's ERC-6492 wrapper does not decode"))).await;
    };
    // A signature from a smart account that does not exist yet names the factory call that creates it. The
    // relayer makes that call first, for the factories this deployment accepts.
    if let Some((factory, calldata)) = &signature.deployment
        && !chains::has_code(&p.network, payment.from).await?
    {
        if !p.network.factories.contains(factory) {
            let why = "the paying account does not exist yet and its factory is not one this relayer calls; deploy the account first";
            return quote(p, Some(("factory_not_allowed", why))).await;
        }
        // Creating an account costs the relayer gas: only for an account that holds what it signed for.
        let balance = encode(IToken::balanceOfCall { account: payment.from });
        let balance = chains::calls_to(&p.network, p.network.token, &[balance]).await?;
        if decode::<IToken::balanceOfCall>(&balance[0])? < payment.value {
            return quote(p, Some(("invalid_payment", "the paying account does not hold the amount it signed for")))
                .await;
        }
        if matches!(
            chains::simulate(&p.network, relayer, *factory, calldata, x402::DEPLOY_GAS).await?,
            Outcome::Reverted(_)
        ) {
            return quote(p, Some(("invalid_payment", "the paying account could not be created"))).await;
        }
        may_spend(p).await?;
        transact(&p.network, key, relayer, *factory, calldata, x402::DEPLOY_GAS).await?;
    }

    let call = Sub3Router::settleCall { order, auth: payment.authorization(signature.signature) }.abi_encode();
    // Tried first, so that a payment that cannot be settled costs nobody anything.
    let purchased = match chains::simulate(&p.network, relayer, p.router, &call, x402::SETTLE_GAS).await? {
        Outcome::Returned(data) => decode::<Sub3Router::settleCall>(&data)?,
        Outcome::Reverted(data) => return quote(p, Some(x402::refusal(&data))).await,
    };
    may_spend(p).await?;
    let (transaction, succeeded) = transact(&p.network, key, relayer, p.router, &call, x402::SETTLE_GAS).await?;

    // What happened is read from the contract, whatever the simulation said.
    let receipt = chains::calls(&p.network, &[receipt_call]).await?;
    let receipt = decode::<Sub3Checkout::orderOfCall>(&receipt[0])?;
    if !receipt.paidAt.is_zero() {
        return paid(p, order_id, &receipt, payment.from, Some(transaction), None).await;
    }
    if succeeded && !purchased {
        // The money was already at the deposit address and the order could not be bought any more.
        return quote(p, Some(REFUNDED)).await;
    }
    quote(p, Some(SETTLEMENT_FAILED)).await
}

const REFUNDED: (&str, &str) =
    ("refunded", "the order could no longer be bought; the money went to the order's refund address");
const SETTLEMENT_FAILED: (&str, &str) =
    ("settlement_failed", "the settlement did not go through and nothing was bought");

async fn resolve_erc6492_deployment(
    on: &Network,
    source: &Source,
    from: Address,
    value: U256,
    deployment: Option<&(Address, alloy_primitives::Bytes)>,
) -> Result<Result<Option<(Address, alloy_primitives::Bytes)>, (&'static str, &'static str)>, ApiError> {
    let Some((factory, calldata)) = deployment else {
        return Ok(Ok(None));
    };
    if chains::has_code(on, from).await? {
        return Ok(Ok(None));
    }
    if !source.factories.contains(factory) {
        return Ok(Err((
            "factory_not_allowed",
            "the paying account does not exist on the network it pays from, and its factory is not one this relayer calls there; deploy the account there first",
        )));
    }
    let balance = chains::calls_to(on, source.token, &[encode(IToken::balanceOfCall { account: from })]).await?;
    if decode::<IToken::balanceOfCall>(&balance[0])? < value {
        return Ok(Err(("invalid_payment", "the paying account does not hold the amount it signed for")));
    }
    Ok(Ok(Some((*factory, calldata.clone()))))
}

async fn simulate_portal_send(
    on: &Network,
    relayer: Address,
    source: &Source,
    transfer: Sub3Portal::Transfer,
    auth: Sub3Portal::Authorization,
    memo: alloy_primitives::Bytes,
    creation: Option<(Address, alloy_primitives::Bytes)>,
) -> Result<Result<(Address, Vec<u8>, u64, Outcome), (&'static str, &'static str)>, ApiError> {
    let send = Sub3Portal::sendCall { transfer, auth, memo }.abi_encode();
    let together = |strict: bool| {
        let (factory, calldata) = creation.clone().unwrap_or_default();
        let calls = vec![
            Call3 { target: factory, allowFailure: !strict, callData: calldata },
            Call3 { target: source.portal, allowFailure: !strict, callData: send.clone().into() },
        ];
        IMulticall3::aggregate3Call { calls }.abi_encode()
    };
    let (target, call, gas) = match creation {
        None => (source.portal, send.clone(), cctp::SEND_GAS),
        Some(_) => (chains::MULTICALL3, together(true), cctp::SEND_GAS + x402::DEPLOY_GAS),
    };
    let tried = match creation {
        None => chains::simulate(on, relayer, source.portal, &send, cctp::SEND_GAS).await?,
        Some(_) => match chains::simulate(on, relayer, chains::MULTICALL3, &together(false), gas).await? {
            Outcome::Returned(data) => {
                let results = <Vec<Result3>>::abi_decode(&data).map_err(|_| super::unexpected())?;
                let [created, sent] = results.as_slice() else { return Err(super::unexpected()) };
                if !created.success {
                    return Ok(Err((
                        "invalid_payment",
                        "the paying account could not be created on the network it pays from",
                    )));
                }
                match sent.success {
                    true => Outcome::Returned(sent.returnData.clone()),
                    false => Outcome::Reverted(sent.returnData.clone()),
                }
            }
            reverted => reverted,
        },
    };
    Ok(Ok((target, call, gas, tried)))
}

#[allow(clippy::too_many_arguments)]
async fn fund_quote(
    network: &Network,
    crossing: &Cctp,
    sources: &[(Source, Network)],
    prefer: Option<u64>,
    relayer: Address,
    user: Address,
    merchant_fee: u128,
    gas_buffer: u128,
    target_amount: u128,
    purpose: FundPurpose,
    resource: &str,
    refused: Option<(&'static str, &str)>,
) -> Result<Response, ApiError> {
    let salt = random_salt()?;
    let fund = x402::FundDetails { recipient: user, amount: target_amount.to_string(), salt };
    let memo_hash = cctp::fund_memo_hash(user, salt);
    let mut offerings: Vec<SourceOffer> = join_all(sources.iter().map(|(source, on)| {
        let transfer = cctp::Transfer {
            recipient: user,
            fee_rate: 0,
            refund_to: user,
            memo_hash,
            relay_to: relayer,
            relay_fee: source.relay_fee.to_string(),
        };
        offer_for_source(Some(crossing), network.decimals, prefer, source, on, transfer, target_amount)
    }))
    .await
    .into_iter()
    .flatten()
    .collect();
    offerings.sort_by_key(|o| Some(o.chain_id) != prefer);
    let offers: Vec<x402::Offer<'_>> = offerings
        .iter()
        .map(|c| x402::Offer {
            chain_id: c.chain_id,
            token: c.token,
            token_name: &c.token_name,
            token_version: &c.token_version,
            amount: c.amount,
            pay_to: c.pay_to,
            transfer: Some(&c.transfer),
        })
        .collect();
    let description = match purpose {
        FundPurpose::Register => format!("Fund {} on {} with USDC for merchant registration", user, network.name),
        FundPurpose::Gas => format!("Fund {} on {} with USDC for transaction gas", user, network.name),
    };
    let required = x402::fund_payment_required(resource, &description, &fund, &offers, refused.map(|(c, _)| c));
    let mut body = required.clone();
    let (code, message) = refused.unwrap_or(("payment_required", "sign one USDC transfer to fund this wallet on Arc"));
    body["error"] = json!(message);
    body["code"] = json!(code);
    body["merchantFee"] = json!(merchant_fee.to_string());
    body["gasBuffer"] = json!(gas_buffer.to_string());
    body["targetAmount"] = json!(target_amount.to_string());
    let mut response = super::json_response(&body, 402);
    let headers = response.headers_mut();
    headers.set(x402::PAYMENT_REQUIRED, &x402::header_value(&required))?;
    headers.set("Cache-Control", "no-store")?;
    Ok(response)
}

#[allow(clippy::too_many_arguments)]
async fn fund_settle(
    env: &Scope<'_>,
    key: &str,
    network: &Network,
    crossing: &Cctp,
    sources: &[(Source, Network)],
    prefer: Option<u64>,
    relayer: Address,
    user: Address,
    merchant_fee: u128,
    gas_buffer: u128,
    target_amount: u128,
    purpose: FundPurpose,
    resource: &str,
    header: &str,
) -> Result<Response, ApiError> {
    let quote_err = |why: (&'static str, &'static str)| {
        fund_quote(
            network,
            crossing,
            sources,
            prefer,
            relayer,
            user,
            merchant_fee,
            gas_buffer,
            target_amount,
            purpose,
            resource,
            Some(why),
        )
    };
    let offered: Vec<(u64, Address)> = sources.iter().map(|(s, _)| (s.id, s.token)).collect();
    let payment = match x402::parse_fund_payment(header, &offered) {
        Ok(p) => p,
        Err(x402::Malformed::Encoding) => {
            return Err(ApiError::bad_request("the PAYMENT-SIGNATURE header is not an x402 payment"));
        }
        Err(x402::Malformed::Unsupported) => {
            return quote_err((
                "unsupported_payment",
                "the payment is for another x402 version, scheme, network or token than this quote",
            ))
            .await;
        }
    };
    let Some((source, on)) = sources.iter().find(|(s, _)| s.id == payment.chain_id) else {
        return quote_err(("unsupported_payment", "that source network is not offered")).await;
    };
    let Some(transfer) = payment.transfer.to_contract() else {
        return quote_err(("invalid_payment", "the payment's crossing is malformed")).await;
    };
    if payment.from != user
        || payment.fund.recipient != user
        || payment.fund.amount != target_amount.to_string()
        || transfer.recipient != user
        || transfer.refundTo != user
        || transfer.memoHash != cctp::fund_memo_hash(user, payment.fund.salt)
        || transfer.feeRate > cctp::MAX_FEE_RATE
        || transfer.relayTo != relayer
        || transfer.relayFee.to::<u128>() < cctp::relay_floor(u128::from(source.relay_fee))
        || cctp::arrives(payment.value, transfer.feeRate, U256::from(transfer.relayFee)) < U256::from(target_amount)
        || payment.value > U256::from(target_amount.saturating_mul(2))
    {
        return quote_err((
            "invalid_payment",
            "the funding crossing does not match this wallet and registration amount",
        ))
        .await;
    }
    let pay_to =
        chains::calls_to(on, source.portal, &[encode(Sub3Portal::depositAddressOfCall { transfer: transfer.clone() })])
            .await?;
    if decode::<Sub3Portal::depositAddressOfCall>(&pay_to[0])? != payment.to {
        return quote_err(("invalid_payment", "the signed transfer is not to this crossing's deposit address")).await;
    }
    let Some(signature) = x402::unwrap_signature(&payment.signature) else {
        return quote_err(("invalid_payment", "the signature's ERC-6492 wrapper does not decode")).await;
    };
    let creation =
        match resolve_erc6492_deployment(on, source, payment.from, payment.value, signature.deployment.as_ref()).await?
        {
            Ok(creation) => creation,
            Err(why) => return quote_err(why).await,
        };
    let id = cctp::transfer_id(&transfer);
    let memo = cctp::fund_memo(user, payment.fund.salt);
    let (target, call, gas, tried) = match simulate_portal_send(
        on,
        relayer,
        source,
        transfer,
        payment.portal_authorization(signature.signature),
        memo,
        creation,
    )
    .await?
    {
        Ok(ok) => ok,
        Err(why) => return quote_err(why).await,
    };
    let burn = match tried {
        Outcome::Returned(data) => {
            let sent = decode::<Sub3Portal::sendCall>(&data)?;
            let gas = chains::source_gas_limit(on, relayer, target, &call, gas).await?;
            if !crate::guard::spending_allowed(env.env(), env.base()).await {
                return Err(ApiError::rate_limited());
            }
            let (transaction, succeeded) = transact(on, key, relayer, target, &call, gas).await?;
            if !succeeded {
                let burns = chains::find_logs(on, source.portal, Sub3Portal::Sent::SIGNATURE_HASH, id).await?;
                match cctp::largest_burn(&burns) {
                    Some(found) => Some(found),
                    None => return quote_err(SETTLEMENT_FAILED).await,
                }
            } else if !sent {
                return quote_err((
                    "refunded",
                    "the money could not be sent across; it went to the refund address on the network it was paid on",
                ))
                .await;
            } else {
                Some(transaction)
            }
        }
        Outcome::Reverted(data) if data.starts_with(&Sub3Portal::NothingToSend::SELECTOR) => {
            let burns = chains::find_logs(on, source.portal, Sub3Portal::Sent::SIGNATURE_HASH, id).await?;
            let found = cctp::largest_burn(&burns);
            if found.is_none() {
                return quote_err(cctp::refusal(&data)).await;
            }
            found
        }
        Outcome::Reverted(data) => {
            return quote_err(cctp::refusal(&data)).await;
        }
    };
    let Some(attested) = attestation(crossing, source, burn, user).await else {
        return Ok(on_its_way(source, burn));
    };
    let receive_call =
        IMessageTransmitter::receiveMessageCall { message: attested.message, attestation: attested.attestation }
            .abi_encode();
    let transaction = match chains::simulate(network, relayer, crossing.transmitter, &receive_call, cctp::ARRIVE_GAS)
        .await?
    {
        Outcome::Returned(_) => {
            let (tx_hash, succeeded) =
                transact(network, key, relayer, crossing.transmitter, &receive_call, cctp::ARRIVE_GAS).await?;
            if succeeded {
                Some(tx_hash)
            } else {
                match chains::simulate(network, relayer, crossing.transmitter, &receive_call, cctp::ARRIVE_GAS).await? {
                    Outcome::Reverted(data) if cctp::nonce_used(&data) => None,
                    _ => return Err(not_arrived()),
                }
            }
        }
        Outcome::Reverted(data) if cctp::nonce_used(&data) => None,
        _ => return Err(not_arrived()),
    };
    let mut body = json!({
        "recipient": user,
        "amountUnits": target_amount.to_string(),
        "transaction": transaction,
        "source": source_json(source, burn),
    });
    let settled = x402::settle_response(source.id, payment.from, burn);
    let mut response = super::json_response(&body, 200);
    let headers = response.headers_mut();
    headers.set(x402::PAYMENT_RESPONSE, &x402::header_value(&settled))?;
    headers.set("Cache-Control", "no-store")?;
    let _ = &mut body;
    Ok(response)
}

/// Settles a payment made on `source`, another network than the order's. The money moves in three steps, each of
/// which anyone can take and none of which can end anywhere else: the portal on `source` burns it for the order's
/// deposit address here; Circle attests the burn; the message is received here (the mint) and the router
/// completes the order. Where an earlier request (or someone else) already took a step, this one continues.
async fn settle_from(
    key: &str,
    p: &Purchase,
    source: &Source,
    on: &Network,
    payment: &x402::Payment,
    order: Sub3Router::Order,
) -> Result<Response, ApiError> {
    let crossing = p.crossing.as_ref().ok_or_else(super::unexpected)?;
    let Some(transfer) = payment.transfer.as_ref().and_then(cctp::Transfer::to_contract) else {
        return quote(p, Some(("invalid_payment", "a payment on another network must name its crossing"))).await;
    };
    let order_id = x402::order_id(&order);
    // The crossing is logged with the order, so that anyone can finish the purchase: it must be this order's. And
    // it must pay this relayer what carrying it costs: the gas is spent whether the order is bought or refunded.
    if transfer.memoHash != order_id
        || transfer.feeRate > cctp::MAX_FEE_RATE
        || transfer.relayTo != p.relayer
        || transfer.relayFee.to::<u128>() < cctp::relay_floor(u128::from(source.relay_fee))
    {
        return quote(p, Some(("invalid_payment", "the crossing is not one quoted here for this order"))).await;
    }
    let receipt_call = encode(Sub3Checkout::orderOfCall { payer: p.router, orderId: order_id });
    let (recipient, receipt, pay_to) = join3(
        chains::calls_to(&p.network, p.router, &[encode(Sub3Router::depositAddressOfCall { order: order.clone() })]),
        chains::calls(&p.network, std::slice::from_ref(&receipt_call)),
        chains::calls_to(on, source.portal, &[encode(Sub3Portal::depositAddressOfCall { transfer: transfer.clone() })]),
    )
    .await;
    // The crossing must end at this order's deposit address, and the payment at the crossing's.
    let recipient = decode::<Sub3Router::depositAddressOfCall>(&recipient?[0])?;
    if transfer.recipient != recipient {
        return quote(p, Some(("invalid_payment", "the crossing does not end at this order's deposit address"))).await;
    }
    if decode::<Sub3Portal::depositAddressOfCall>(&pay_to?[0])? != payment.to {
        return quote(p, Some(("invalid_payment", "the signed transfer is not to this crossing's deposit address")))
            .await;
    }
    let receipt = decode::<Sub3Checkout::orderOfCall>(&receipt?[0])?;
    if !receipt.paidAt.is_zero() {
        return paid(p, order_id, &receipt, payment.from, None, Some((source, None))).await;
    }
    let relayer = x402::relayer_address(key).ok_or_else(|| ApiError::internal("RELAYER_KEY is invalid"))?;
    let Some(signature) = x402::unwrap_signature(&payment.signature) else {
        return quote(p, Some(("invalid_payment", "the signature's ERC-6492 wrapper does not decode"))).await;
    };
    let creation =
        match resolve_erc6492_deployment(on, source, payment.from, payment.value, signature.deployment.as_ref()).await?
        {
            Ok(creation) => creation,
            Err(why) => return quote(p, Some(why)).await,
        };

    // Has the money arrived here already (received by someone else, or by a request that then stopped)?
    let balance = [encode(IToken::balanceOfCall { account: recipient })];
    let balance = chains::calls_to(&p.network, p.network.token, &balance).await?;
    let arrived = !decode::<IToken::balanceOfCall>(&balance[0])?.is_zero();
    let mut burn = None;
    let mut attested = None;
    if !arrived {
        let id = cctp::transfer_id(&transfer);
        let fee_rate = transfer.feeRate;
        let relay_fee = U256::from(transfer.relayFee);
        // The order is logged with the burn, so that the purchase can be finished from the chain alone if this
        // request never gets that far (`sweep`).
        let memo = order.abi_encode().into();
        let (target, call, gas, tried) = match simulate_portal_send(
            on,
            relayer,
            source,
            transfer,
            payment.portal_authorization(signature.signature),
            memo,
            creation,
        )
        .await?
        {
            Ok(ok) => ok,
            Err(why) => return quote(p, Some(why)).await,
        };
        match tried {
            Outcome::Returned(data) => {
                // Nothing has been burned yet. A crossing that can only end in a refund is not started: it would
                // leave the payer's money on another network than it was paid on. Whether Sub3Checkout would sell
                // the order is asked again now: the quote can be minutes old.
                buyable(p).await?;
                if U256::from(order.expectedPrice) != p.item.price.to::<U256>()
                    || U256::from(order.expectedCredits) != p.item.credits.to::<U256>()
                {
                    let why = "the item's price or credits changed since the order was quoted; pay the new quote";
                    return quote(p, Some(("terms_changed", why))).await;
                }
                let price = logic::quote(p.item.kind, p.item.price.to(), p.units, p.network.decimals)?;
                if cctp::arrives(payment.value, fee_rate, relay_fee) < U256::from(price.total) {
                    let why = "the payment does not cover the price and the crossing";
                    return quote(p, Some(("invalid_payment", why))).await;
                }
                let sent = decode::<Sub3Portal::sendCall>(&data)?;
                let gas = chains::source_gas_limit(on, relayer, target, &call, gas).await?;
                may_spend(p).await?;
                let (transaction, succeeded) = transact(on, key, relayer, target, &call, gas).await?;
                if !succeeded {
                    // The transaction this request ended up waiting for failed. That is not yet "nothing moved": it
                    // can be a second one, sent when the first seemed lost, failing because the first did the work.
                    // What happened is read from the portal's log, never assumed.
                    let burns = chains::find_logs(on, source.portal, Sub3Portal::Sent::SIGNATURE_HASH, id).await?;
                    match cctp::largest_burn(&burns) {
                        Some(found) => burn = Some(found),
                        None => return quote(p, Some(SETTLEMENT_FAILED)).await,
                    }
                } else if !sent {
                    // The money was already at the crossing's deposit address and could not be burned.
                    let why = "the money could not be sent across; it went to the refund address on the network it was paid on";
                    return quote(p, Some(("refunded", why))).await;
                } else {
                    burn = Some(transaction);
                }
            }
            // Nothing to send: the signature is no good, or it was used and the money has left already. The
            // portal says which, in a log with the crossing's id.
            Outcome::Reverted(data) if data.starts_with(&Sub3Portal::NothingToSend::SELECTOR) => {
                let burns = chains::find_logs(on, source.portal, Sub3Portal::Sent::SIGNATURE_HASH, id).await?;
                burn = cctp::largest_burn(&burns);
                if burn.is_none() {
                    return quote(p, Some(cctp::refusal(&data))).await;
                }
            }
            Outcome::Reverted(data) => {
                // Nothing moved, and nothing would: say so in the most useful words.
                let price = logic::quote(p.item.kind, p.item.price.to(), p.units, p.network.decimals)?;
                if cctp::arrives(payment.value, fee_rate, relay_fee) < U256::from(price.total) {
                    let why = "the payment does not cover the price and the crossing";
                    return quote(p, Some(("invalid_payment", why))).await;
                }
                return quote(p, Some(cctp::refusal(&data))).await;
            }
        }
        let Some(found) = attestation(crossing, source, burn, recipient).await else {
            return Ok(on_its_way(source, burn));
        };
        attested = Some(found);
    }

    let (transaction, succeeded) =
        match arrive(&p.network, crossing, p.router, key, relayer, &order, attested, false).await? {
            Arrival::Sent(transaction, succeeded) => (transaction, succeeded),
            Arrival::Refunded => return quote(p, Some(REFUNDED)).await,
            Arrival::NotYet => return Err(not_arrived()),
        };

    let receipt = chains::calls(&p.network, &[receipt_call]).await?;
    let receipt = decode::<Sub3Checkout::orderOfCall>(&receipt[0])?;
    if !receipt.paidAt.is_zero() {
        return paid(p, order_id, &receipt, payment.from, Some(transaction), Some((source, burn))).await;
    }
    if succeeded {
        // The money arrived and the order could no longer be bought (its price changed, the item is gone).
        return quote(p, Some(REFUNDED)).await;
    }
    Err(not_arrived())
}

/// What became of an attempt to bring a crossing to its end here.
enum Arrival {
    /// The transaction that received the money (if it had not arrived yet) and completed the order, and whether it
    /// succeeded. Completing buys the order or refunds it: the order's receipt says which.
    Sent(B256, bool),
    /// The money was received and used before, and the order is not paid: it was refunded.
    Refunded,
    /// Nothing can be done yet.
    NotYet,
}

/// Here, in one transaction: the mint (`attested`, unless the money has arrived already) and the order. Tried
/// first with every call allowed to fail, to learn what would happen. With `only_to_buy`, a crossing that would
/// end in a refund is left as it is.
#[allow(clippy::too_many_arguments)]
async fn arrive(
    network: &Network,
    crossing: &Cctp,
    router: Address,
    key: &str,
    relayer: Address,
    order: &Sub3Router::Order,
    attested: Option<cctp::Attested>,
    only_to_buy: bool,
) -> Result<Arrival, ApiError> {
    let arrival = |strict: bool| {
        let mut calls = Vec::new();
        if let Some(cctp::Attested { message, attestation }) = &attested {
            let call =
                IMessageTransmitter::receiveMessageCall { message: message.clone(), attestation: attestation.clone() };
            calls.push(Call3 { target: crossing.transmitter, allowFailure: true, callData: call.abi_encode().into() });
        }
        let complete = Sub3Router::completeCall { order: order.clone() }.abi_encode();
        calls.push(Call3 { target: router, allowFailure: !strict, callData: complete.into() });
        IMulticall3::aggregate3Call { calls }.abi_encode()
    };
    let results =
        match chains::simulate(network, relayer, chains::MULTICALL3, &arrival(false), cctp::ARRIVE_GAS).await? {
            Outcome::Returned(data) => <Vec<Result3>>::abi_decode(&data).map_err(|_| super::unexpected())?,
            Outcome::Reverted(_) => return Ok(Arrival::NotYet),
        };
    let (Some(complete), received) = (results.last(), results.len() == 2 && results[0].success) else {
        return Err(super::unexpected());
    };
    if !complete.success {
        // Nothing at the deposit address. If the message was already received, the money has been used, and
        // since the order is not paid, it was refunded.
        let nothing = complete.returnData.starts_with(&Sub3Router::NothingToSettle::SELECTOR);
        let used = results.len() == 2 && cctp::nonce_used(&results[0].returnData);
        return Ok(if nothing && !received && used { Arrival::Refunded } else { Arrival::NotYet });
    }
    if only_to_buy && !decode::<Sub3Router::completeCall>(&complete.returnData)? {
        return Ok(Arrival::NotYet);
    }
    let (transaction, succeeded) =
        transact(network, key, relayer, chains::MULTICALL3, &arrival(true), cctp::ARRIVE_GAS).await?;
    Ok(Arrival::Sent(transaction, succeeded))
}

/// How many crossings one sweep brings to their end at most: the rest wait for the next.
const SWEEP_ARRIVALS: usize = 5;
/// Burns in the newest blocks of a source network are left to the request that made them.
const SWEEP_SKIP_BLOCKS: u64 = 45;
// Leave a connection free for Circle or the destination RPC while other sources are being scanned.
const SWEEP_PARALLEL_SCANS: usize = 5;

/// Finishes purchases nobody came back for: a payment burned on a source network whose request then stopped (or
/// whose client never sent it again). Runs on a schedule and keeps nothing: the portal logs each burn with the
/// order it is for, so everything is found on the chains. Each logged order is checked against the address the
/// money was sent to, which is derived from it, before anything is done with it. Returns how many it finished.
pub async fn sweep(env: &Scope<'_>) -> Result<usize, ApiError> {
    let network = chains::load(env)?;
    let (Some(router), Ok(key), Some(crossing)) = (network.router, env.secret("RELAYER_KEY"), network.cctp.clone())
    else {
        return Ok(0);
    };
    let relayer = x402::relayer_address(&key).ok_or_else(|| ApiError::internal("RELAYER_KEY is invalid"))?;
    let contract = network.contract()?;
    let mut finished = 0;
    // A dead RPC on one source should not block recovery on others. Only the reads
    // run concurrently. Finish arrivals serially since they use the same relayer nonce.
    let mut scans = stream::iter(&network.sources)
        .map(|source| {
            let on = chains::source_network(env, &network, source);
            async move {
                let topic = Sub3Portal::Sent::SIGNATURE_HASH;
                let read = chains::recent_logs(&on, source.portal, topic, SWEEP_SKIP_BLOCKS);
                let logs = before_deadline(read, chains::sleep_ms(20_000))
                    .await
                    .unwrap_or_else(|| Err(ApiError::unavailable("source log scan timed out")));
                (source, logs)
            }
        })
        .buffer_unordered(SWEEP_PARALLEL_SCANS);
    while let Some((source, logs)) = scans.next().await {
        let logs = match logs {
            Ok(logs) => logs,
            Err(error) => {
                worker::console_warn!("sweep: chain {} could not be searched: {}", source.id, error.message);
                continue;
            }
        };
        let crossings: Vec<_> = logs.iter().filter_map(cctp::logged_order).collect();
        // One read here for all of them: is the money's destination this order's deposit address, is the order
        // paid, has the money arrived.
        for crossings in crossings.chunks(30) {
            let calls: Vec<_> = crossings
                .iter()
                .flat_map(|c| {
                    let id = x402::order_id(&c.order);
                    [
                        (router, encode(Sub3Router::depositAddressOfCall { order: c.order.clone() })),
                        (contract, encode(Sub3Checkout::orderOfCall { payer: router, orderId: id })),
                        (network.token, encode(IToken::balanceOfCall { account: c.recipient })),
                    ]
                })
                .collect();
            let read = chains::multicall(&network, &calls).await?;
            for (c, read) in crossings.iter().zip(read.chunks(3)) {
                if finished >= SWEEP_ARRIVALS {
                    return Ok(finished);
                }
                let deposit = decode::<Sub3Router::depositAddressOfCall>(&read[0])?;
                let paid = !decode::<Sub3Checkout::orderOfCall>(&read[1])?.paidAt.is_zero();
                if deposit != c.recipient || paid {
                    continue;
                }
                // A burn that cannot pay for the order is not this order's money (anyone can burn a little to
                // any address): nothing is spent on it.
                let price = logic::quote(c.order.kind, c.order.expectedPrice.to(), c.order.units, network.decimals);
                if !price.is_ok_and(|price| c.amount >= U256::from(price.total)) {
                    continue;
                }
                let attested = if decode::<IToken::balanceOfCall>(&read[2])?.is_zero() {
                    let url =
                        format!("{}/v2/messages/{}?transactionHash={}", crossing.api, source.domain, c.transaction);
                    let found = match chains::get_json(&url).await {
                        Ok((200, Some(answer))) => cctp::attested(&answer, c.recipient),
                        _ => None,
                    };
                    // Not attested yet: the next sweep looks again.
                    let Some(found) = found else { continue };
                    Some(found)
                } else {
                    None
                };
                // Only purchases: a merchant is paid and sub3's fee covers the gas. A crossing that can only be
                // refunded is left to whoever paid it (the same payment sent again refunds it): finishing those
                // unasked would let anyone spend the relayer's gas at will.
                match arrive(&network, &crossing, router, &key, relayer, &c.order, attested, true).await {
                    Ok(Arrival::Sent(transaction, succeeded)) => {
                        finished += 1;
                        worker::console_log!(
                            "sweep: crossing {} from chain {} finished in {} (succeeded: {})",
                            c.transaction,
                            source.id,
                            transaction,
                            succeeded
                        );
                    }
                    Ok(_) => {}
                    Err(error) => worker::console_warn!("sweep: crossing {}: {}", c.transaction, error.message),
                }
            }
        }
        // Direct Arc wallet fundings (`sub3:fund:v1`) whose client left before receiveMessage ran.
        let min_fund = U256::from(10u128.saturating_pow(u32::from(network.decimals)));
        for f in logs.iter().filter_map(cctp::logged_fund) {
            if finished >= SWEEP_ARRIVALS {
                return Ok(finished);
            }
            if f.amount < min_fund {
                continue;
            }
            let url = format!("{}/v2/messages/{}?transactionHash={}", crossing.api, source.domain, f.transaction);
            let found = match chains::get_json(&url).await {
                Ok((200, Some(answer))) => cctp::attested(&answer, f.recipient),
                _ => None,
            };
            let Some(attested) = found else { continue };
            let receive_call = IMessageTransmitter::receiveMessageCall {
                message: attested.message,
                attestation: attested.attestation,
            }
            .abi_encode();
            match chains::simulate(&network, relayer, crossing.transmitter, &receive_call, cctp::ARRIVE_GAS).await {
                Ok(Outcome::Returned(_)) => {
                    match transact(&network, &key, relayer, crossing.transmitter, &receive_call, cctp::ARRIVE_GAS).await
                    {
                        Ok((transaction, succeeded)) => {
                            finished += 1;
                            worker::console_log!(
                                "sweep: funding {} from chain {} finished in {} (succeeded: {})",
                                f.transaction,
                                source.id,
                                transaction,
                                succeeded
                            );
                        }
                        Err(error) => worker::console_warn!("sweep: funding {}: {}", f.transaction, error.message),
                    }
                }
                Ok(_) => {}
                Err(error) => worker::console_warn!("sweep: funding {}: {}", f.transaction, error.message),
            }
        }
    }
    Ok(finished)
}

/// Circle's attestation of the burn in transaction `burn`, asked for until it is there or the wait is over.
async fn attestation(
    crossing: &Cctp,
    source: &Source,
    burn: Option<B256>,
    recipient: Address,
) -> Option<cctp::Attested> {
    let url = format!("{}/v2/messages/{}?transactionHash={}", crossing.api, source.domain, burn?);
    for _ in 0..ATTESTATION_WAIT_MS / ATTESTATION_POLL_MS {
        // 404 until Circle has seen the transaction; any failure is "not yet".
        if let Ok((200, Some(answer))) = chains::get_json(&url).await
            && let Some(found) = cctp::attested(&answer, recipient)
        {
            return Some(found);
        }
        chains::sleep_ms(ATTESTATION_POLL_MS).await;
    }
    None
}

/// 202: the payment was taken on `source` and has not arrived yet. The same payment sent again continues.
fn on_its_way(source: &Source, burn: Option<B256>) -> Response {
    let body = json!({
        "code": "crossing",
        "error": "the payment is on its way from the network it was paid on; send the same payment again for the receipt, and do not sign another",
        "source": source_json(source, burn),
    });
    let mut response = super::json_response(&body, 202);
    let headers = response.headers_mut();
    let _ = headers.set("Retry-After", "5");
    let _ = headers.set("Cache-Control", "no-store");
    response
}

fn source_json(source: &Source, burn: Option<B256>) -> Value {
    json!({ "network": x402::network_id(source.id), "transaction": burn })
}

fn not_arrived() -> ApiError {
    ApiError::unavailable("the payment has not arrived yet; send the same payment again")
}

/// 200 with the order's receipt (as `/v1/orders/{payer}/{orderId}` shows it) and the settlement transaction.
/// `source` is the network the payment was made on when it is not this one, and the burn there if known.
async fn paid(
    p: &Purchase,
    order_id: B256,
    receipt: &Sub3Checkout::Order,
    payer: Address,
    transaction: Option<B256>,
    source: Option<(&Source, Option<B256>)>,
) -> Result<Response, ApiError> {
    let head = chains::head(&p.network).await?;
    let mut body = super::order_json(&p.network, &p.product, p.router, order_id, receipt, head)?;
    body["transaction"] = json!(transaction);
    // x402 reports the payer's payment: on the network it was made on.
    let settled = match source {
        Some((source, burn)) => {
            body["source"] = source_json(source, burn);
            x402::settle_response(source.id, payer, burn)
        }
        None => x402::settle_response(p.network.id, payer, transaction),
    };
    let mut response = super::json_response(&body, 200);
    let headers = response.headers_mut();
    headers.set(x402::PAYMENT_RESPONSE, &x402::header_value(&settled))?;
    headers.set("Cache-Control", "no-store")?;
    Ok(response)
}

/// Signs and broadcasts a transaction from the relayer and waits for it: its hash, and whether it succeeded.
///
/// The nonce is the node's count of the relayer's transactions, pending ones included. Two requests can still sign
/// for the same nonce. Either the node refuses the second, or (two nodes, each having seen only one) both are
/// accepted and only one is ever mined; the other finds its nonce used without it, and signs again for the next.
async fn transact(
    network: &Network,
    key: &str,
    relayer: Address,
    to: Address,
    data: &[u8],
    gas: u64,
) -> Result<(B256, bool), ApiError> {
    for attempt in 0..SEND_ATTEMPTS {
        let (nonce, gas_price, tip) = chains::sender_state(network, relayer).await?;
        let max_fee_per_gas = gas_price.saturating_mul(2);
        let transaction = x402::Transaction {
            chain_id: network.id,
            nonce,
            max_priority_fee_per_gas: tip.unwrap_or(gas_price / 10).min(max_fee_per_gas),
            max_fee_per_gas,
            gas,
            to,
            data,
        };
        let (raw, hash) = x402::sign(&transaction, key).ok_or_else(|| ApiError::internal("RELAYER_KEY is invalid"))?;
        if let Err(refusal) = chains::send_raw(network, &raw).await? {
            let refusal = refusal.to_ascii_lowercase();
            if ["nonce", "replacement", "underpriced"].iter().any(|word| refusal.contains(word)) {
                chains::sleep_ms(150 * (attempt + 1)).await;
                continue;
            }
            if !refusal.contains("already known") {
                // Most likely the relayer is out of funds: someone has to know.
                worker::console_error!("relayer {} could not send on chain {}: {}", relayer, network.id, refusal);
                return Err(unavailable_here());
            }
        }
        if let Some(succeeded) = mined(network, relayer, nonce, hash).await? {
            return Ok((hash, succeeded));
        }
    }
    Err(ApiError::unavailable("the relayer is busy; send the same payment again"))
}

/// Waits for the relayer's transaction `hash`, sent with `nonce`: whether it succeeded, or `None` when another of
/// the relayer's transactions was mined with that nonce and this one never will be.
async fn mined(network: &Network, relayer: Address, nonce: u64, hash: B256) -> Result<Option<bool>, ApiError> {
    let mut seen_used = 0;
    for _ in 0..RECEIPT_WAIT_MS / RECEIPT_POLL_MS {
        let (status, count) = chains::sent_state(network, hash, relayer).await?;
        if status.is_some() {
            return Ok(status);
        }
        if count > nonce {
            // The nonce is used and this transaction has no receipt. Another of the relayer's took it; or a node
            // counts the transaction before it can show its receipt (endpoints behind one address, or several
            // providers, do). Sending it again would then fail and report a payment that went through as failed:
            // it is given up only after the receipt stayed away for a while.
            seen_used += 1;
            if seen_used > DISPLACED_POLLS {
                return Ok(None);
            }
        }
        chains::sleep_ms(RECEIPT_POLL_MS).await;
    }
    Err(ApiError::unavailable(
        "the settlement was sent and is not confirmed yet; send the same payment again for its result",
    ))
}

fn unavailable_here() -> ApiError {
    ApiError::unavailable("x402 purchases are not available right now")
}

fn random_salt() -> Result<B256, ApiError> {
    let mut salt = [0u8; 32];
    getrandom::fill(&mut salt).map_err(|_| ApiError::internal("no randomness"))?;
    Ok(B256::from(salt))
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;
    use std::future::{pending, ready};

    #[test]
    fn a_slow_source_cannot_block_the_selected_quote() {
        let selected = before_deadline(ready(137), pending());
        let stalled = before_deadline(pending::<u64>(), ready(()));
        assert_eq!(join(selected, stalled).now_or_never(), Some((Some(137), None)));
        assert_eq!(quote_budget_ms(Some(137), 137), quote_budget_ms(None, 137));
        for id in [1, 10, 8453, 42161] {
            assert!(quote_budget_ms(Some(137), id) < quote_budget_ms(Some(137), 137));
            assert!(quote_budget_ms(Some(5042), id) < quote_budget_ms(None, id));
        }
    }

    #[test]
    fn source_domain_must_match_the_requested_chain_and_token() {
        // Independently encoded EIP-712 domain for Ethereum USDC ("USD Coin", "2").
        let token = alloy_primitives::address!("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48");
        let separator = alloy_primitives::b256!("0x06c37168a7db5138defc7866392bb87a741f9b3d104deb5094588ce041cae335");
        for name in ["USD Coin", "USDC"] {
            assert_eq!(signing_name(1, token, name, "2", separator).unwrap(), "USD Coin");
        }
        for chain in [10, 137, 42161] {
            assert!(signing_name(chain, token, "USD Coin", "2", separator).is_err());
        }
        assert!(signing_name(1, token, "USD Coin", "1", separator).is_err());
        assert!(signing_name(1, Address::ZERO, "USD Coin", "2", separator).is_err());
    }

    #[test]
    fn fund_purpose_parses_register_and_gas() {
        assert_eq!(parse_fund_purpose(None).unwrap(), FundPurpose::Register);
        assert_eq!(parse_fund_purpose(Some("register")).unwrap(), FundPurpose::Register);
        assert_eq!(parse_fund_purpose(Some("gas")).unwrap(), FundPurpose::Gas);
        assert!(parse_fund_purpose(Some("other")).is_err());
    }
}
