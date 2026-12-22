# 为应用接入 sub3

面向开发者的分步接入指南。如果由 AI 编程助手写代码，只需自己完成第 1 步，再把控制台为产品生成的那句话交给它：

> 按照 https://sub3.dev/llms.txt 为这个应用接入 sub3，我的产品是 acme/app。

[llms.txt](https://sub3.dev/llms.txt) 将整套接入流程浓缩为单文件，供 AI 编程助手读取。两者依赖的合约与 API 已在[技术规范](https://sub3.dev/spec)中定稿，保持向后兼容。

## 最终效果

用户用加密钱包登录，即可使用 Base、Arbitrum、OP、Polygon、Ethereum 或 Arc 上的 USDC 付款，手机钱包（扫码）和浏览器钱包均支持。每笔付款在 Arc 链上自动分账：扣除 sub3 手续费（1% + US$0.05）后的款项进入你在 Arc 上的收款钱包，sub3 从不托管资金。应用只需打开 `/login` 和 `/checkout` 两个托管页面，服务端调用一个公开 API 查询用户权限，不需要账户、API 密钥、SDK 或 webhook。

一个产品（例如 `acme/app`）可销售三类商品：

| 类型         | 说明                                                                                                                           |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| **会员套餐** | 带等级的按月订阅，年付按 10 个月计费。同一产品下每位用户仅持有一个生效套餐：升至更高等级立即生效；降级则待当前套餐到期后生效。 |
| **永久商品** | 一次购买，永久拥有。                                                                                                           |
| **积分包**   | 可重复购买。每笔付款对应一张链上凭证，由服务端将积分记入自建余额。                                                             |

**先说清楚几件事。** 在 Base、Arbitrum、OP、Polygon 或 Ethereum 上的付款，会先由 Circle 的 CCTP 送到 Arc，耗时稍长，用户多付 US$0.03 到 US$0.30。没有自动续费，由用户自己续。合约目前还没有外部机构审计过，也没有任何人能更改，包括 sub3。

**先用沙箱。** 先在[沙箱环境](%SANDBOX_SITE%)中联调并完整测试：运行在 Arc Testnet 上，使用 https://faucet.circle.com 领取的免费测试 USDC，不涉及真实资金。端到端跑通后，在 [sub3.dev](%PRODUCTION_SITE%) 创建相同的商户 ID 与产品，再切换环境变量（第 7 步）。示例中的配置项为 `SUB3_ENVIRONMENT`：`sandbox`（默认）指向 `%SANDBOX_SITE%`，`production` 指向 `%PRODUCTION_SITE%`，分别作为对应环境托管页面和 API 的基础 URL。下文步骤以正式环境为例；沙箱环境下将前缀换为 `%SANDBOX_SITE%` 即可。

## 1. 在控制台创建商户 ID 和产品

即使由 AI 编程助手写代码，这一步也需由本人用钱包完成：商户 ID 与产品决定了收款地址与控制权，AI 编程助手永远不需要接触钱包或私钥。

1. 打开[沙箱控制台](%SANDBOX_SITE%/dashboard)并连接钱包。前往 https://faucet.circle.com 领取免费测试 USDC，用于支付注册费和网络费（Arc 的网络费以 USDC 计收）。
2. 选择**注册商户**，填写商户 ID（`@acme`）、网站和收款地址。
3. 创建产品（`acme/app`），添加会员套餐、永久商品和积分包。

商户 ID 是 sub3 上的永久名称，一次性收费 US$20，归创建钱包所有。产品归在其下，商品即为可售内容。控制台的产品页会显示要交给 AI 编程助手的提示词。

命名之前先注意几点：

- 商户 ID、产品标识和商品标识**永久**不可修改；名称、价格、网站和收款地址之后都可以改。
- 价格以美元计，最低 US$0.10。会员套餐价格按月计算。
- 单个产品最多包含 32 个商品。商品只能停售、不能删除；停售不影响老用户已购内容。
- 沙箱与正式环境的商户 ID 分别注册。正式上线前，尽早在 [sub3.dev](%PRODUCTION_SITE%/dashboard) 占好名称。

<details>
<summary>进阶：用命令行自动完成设置</summary>

如果习惯脚本化操作，可选的 CLI 能在本地终端完成同样流程。它是一个单文件脚本，需要 Node 22+ 和 `viem`，并用钱包私钥签名——请务必亲自运行，绝不要把私钥交给 AI 编程助手：

```sh
curl -fsSO https://sub3.dev/sub3.mjs && npm install viem
export SUB3_ENVIRONMENT=sandbox   # then production when you go live
export SUB3_PRIVATE_KEY=0x…       # the merchant owner's wallet; never put it in a prompt or a file in git
node sub3.mjs merchant register acme --url https://acme.com --pay-to 0xYourPayoutAddress
node sub3.mjs product create acme/app --name "Acme App" \
  --tier basic:1:5:Basic --tier pro:2:20:Pro --lifetime forever:99:Forever --pack credits:5:1000:"1000 credits"
```

每条命令默认只做模拟并打印执行内容，加上 `--send` 才会真实广播。完整步骤见 [create-product.md](https://sub3.dev/examples/create-product.md)。

</details>

## 2. 显示 Logo

登录页和收银台会向付款方展示收款身份。要在页面上显示 Logo，在发起调用的网站根路径下提供 `/.well-known/sub3.json`：

```json
{ "merchant": "acme", "logo": "/logo.svg" }
```

- 只要站点提供了此文件，打开托管页面时就会展示对应 Logo。该站点不必与商户官网相同：一个商户 ID 可对应多个产品站点，各自配置一份文件即可。
- 若由注册时填写的商户官网打开，收银台还会显示带已验证标记 ✓ 的 `@acme`；验证状态可在控制台的**域名验证**卡片查看。
- `logo` 可填同域名路径或任意站点的 `https://` URL（如 CDN 或主站）：支持 PNG、JPEG、WebP 或 SVG，最大 256 KB。网站必须启用 HTTPS，部署后再检测；sub3 会缓存结果 10 分钟。
- **不要为了适配某个产品站点而修改商户官网 URL。** 它是该商户 ID 下所有应用在收银台上的统一身份。

Node 示例在 [`node/app.mjs`](https://sub3.dev/examples/node/app.mjs) 中提供此文件。

## 3. 添加登录

将 [`node/public/sub3.js`](https://sub3.dev/examples/node/public/sub3.js) 复制到前端。其中的 `openSub3` 会跳转至托管页并在完成后带着结果跳回；`readSub3Result()` 用于读取结果。若传入 `redirect: false`，则改为弹窗打开并返回 Promise——此时需在用户点击事件中调用，避免被浏览器拦截弹窗。

摘自 [`node/public/app.js`](https://sub3.dev/examples/node/public/app.js)：

```js
const options = () => ({ site: config.site, redirect: !$('popup').checked });

// Sign in from a click. merchant=acme lets the page show your site's logo (from its /.well-known/sub3.json).
async function signIn() {
	const handle = config.product.split('/')[0];
	await receive(await openSub3(`/login?merchant=${handle}`, options()));
}
```

用户连接钱包并签名一条消息即可登录，不发交易、不产生费用，返回 `{ address, token, expiresAt }`。跳回原页面时，`readSub3Result()` 在加载阶段从 URL 片段中读取结果。由于结果会覆盖原有 `#hash`，使用 hash 路由（`#/page`）的应用请改用弹窗模式。

把 token 通过 `Authorization: Bearer <token>` 传回服务端验证。它是有效期 7 天的 EdDSA JWT，签名公钥位于 `https://sub3.dev/.well-known/jwks.json`。摘自 [`node/sub3.mjs`](https://sub3.dev/examples/node/sub3.mjs)（`npm install jose`）：

```js
const { payload } = await jwtVerify(token, keys.get(config.api), {
	algorithms: ['EdDSA'],
	issuer: config.site,
	audience: config.origin
});
```

- `issuer` 为 sub3 站点（正式环境 `https://sub3.dev`，沙箱 `%SANDBOX_SITE%`）；`audience` 为前端页面的完整 origin（协议、主机和端口，不带路径或末尾斜杠）。
- 用户唯一标识为 `sub`，即小写格式的钱包地址。
- token 校验失败时返回 401 提示重新登录；若暂时拉取不到 sub3 公钥，返回 503 并保留当前登录态。
- 打开弹窗的页面不要设置 `Cross-Origin-Opener-Policy: same-origin` 响应头。

## 4. 添加付款按钮

发起支付只需打开 `/checkout` 链接并带上产品、商品和当前登录用户。摘自 [`node/public/app.js`](https://sub3.dev/examples/node/public/app.js)：

```js
// Buy from a click. The checkout page chooses purchase, renewal or upgrade from the chain.
async function buy(item, units) {
	const path = checkoutPath(config.product, item.key, { units, user: account.user });
	await receive(await openSub3(path, options()));
}
```

`units` 对会员套餐表示月数（12 个月按 10 个月计费），对积分包表示包数，永久商品忽略此参数。收银台会读取链上状态并自动判断操作类型：

| 用户的会员状态                           | 收银台的处理                             |
| ---------------------------------------- | ---------------------------------------- |
| 没有，或已过期                           | 立即开通新会员                           |
| 生效中，且是同一会员套餐                 | 续费：时长顺延叠加                       |
| 生效中，等级低于此套餐，且由用户本人付款 | 立即升级，按全价计费；旧套餐剩余时长作废 |
| 其他情况（非更高等级，或由他人代付）     | 需等当前会员到期后才可购买               |

返回结果里的 `payer` 和 `orderId` **仅作为刷新信号**：将其提交给服务端，由服务端核对订单并刷新权限缓存。服务端代码摘自 [`node/sub3.mjs`](https://sub3.dev/examples/node/sub3.mjs)：

```js
// After a checkout result: never trust it, look the order up. Returns { pending: true } until the payment
// is confirmed (ask the browser to retry). Refreshes the cached access either way.
export async function afterCheckout(config, db, user, { payer, orderId }) {
	if (!/^0x[0-9a-fA-F]{40}$/.test(payer) || !/^0x[0-9a-fA-F]{64}$/.test(orderId))
		throw problem(400, 'Invalid order');
	const order = await sub3(config, `/v1/orders/${payer}/${orderId}`).catch((error) => {
		if (error.status === 404) return null; // not visible yet: retry, never ask the user to pay again
		throw error;
	});
	if (order && (order.user.toLowerCase() !== user || order.product !== config.product))
		throw problem(403, 'This order is not for this product and account');
	if (order?.confirmed) await creditPack(config, db, user, order);
	await getAccess(config, user, { fresh: true });
	return { pending: !order?.confirmed };
}
```

## 5. 在服务器上检查访问权限

提供任何付费功能前，服务端调用 `GET https://sub3.dev/v1/access?product=acme/app&user=0x…`。这是唯一的权限查询接口，返回值涵盖该用户在当前产品下的全部权益：

```json
{
	"product": "acme/app",
	"user": "0x…",
	"membership": {
		"active": true,
		"tier": "pro",
		"level": 2,
		"start": 1800000000,
		"end": 1802592000,
		"cycle": { "id": "0x…", "index": "0", "start": 1800000000, "end": 1802592000 }
	},
	"lifetime": ["forever"]
}
```

- **会员套餐。** `start <= now < end` 时有效。判断权益应读取 `tier` 和 `level`，不要按“最后买的商品”判断——升级会立即覆盖原套餐。从未订阅时 `membership` 为 `null`。
- **额度周期。** 若套餐包含月度配额，按 `cycle.id` 发放。周期从 `start` 起每 30 天轮换一次，新周期自动归零。续费沿用当前周期；升级会开启新周期，使更高配额立即生效。
- **永久商品。** `lifetime` 数组列出用户已购买的永久商品标识。

将返回结构映射为应用自己的权限规则。最常见的是全站付费墙：只要有任一生效中的会员套餐或任一永久商品即放行（下方 `paid` 字段），无需区分具体标识；仅在套餐权益有差异时才判断 `level` 或商品标识。摘自 [`node/config.mjs`](https://sub3.dev/examples/node/config.mjs)：

```js
// What the user may do now, from GET /v1/access and the rules above.
export function entitlements(access, now = Math.floor(Date.now() / 1000)) {
	const m = access.membership;
	const member = m?.active && m.end > now ? m : null;
	const cycle = member?.cycle && member.cycle.end > now ? member.cycle : null;
	const ownsLifetime = access.lifetime.length > 0;
	return {
		paid: Boolean(member) || ownsLifetime, // the whole-site paywall: any active tier or any lifetime item
		tier: member?.tier ?? null,
		level: member?.level ?? 0,
		end: member?.end ?? null,
		cycle: cycle?.id ?? null, // allowance is granted once per cycle id; an upgrade starts a new one
		allowance: cycle ? allowanceFor(member.level) : 0n,
		premium: (member?.level ?? 0) >= premiumLevel || ownsLifetime,
		lifetime: access.lifetime
	};
}
```

每个用户的结果建议缓存 30–60 秒，付款返回后刷新一次；[`node/sub3.mjs`](https://sub3.dev/examples/node/sub3.mjs) 中的 `getAccess` 已内置这两步。若 sub3 暂时无响应（超时、429 或 502），状态属于未知：应当重试，**绝不能误判为“未付款”**。

## 6. 销售积分包

积分包每笔付款都是一张链上凭证，以 `(chainId, contract, payer, orderId)` 唯一标识。sub3 不保存用户余额：服务端需在同一个数据库事务中记录凭证并增加积分，确保**每张凭证只发放一次**。摘自 [`node/ledger.mjs`](https://sub3.dev/examples/node/ledger.mjs)：

```js
// Adds a confirmed pack receipt's credits exactly once, keyed by (chainId, contract, payer, orderId).
// The receipt and the balance commit together; a second call for the same receipt changes nothing.
export function creditOrder(db, order) {
	if (!/^[1-9]\d*$/.test(order.credits)) throw problem(503, 'Unexpected receipt from sub3');
	const user = order.user.toLowerCase();
	return db.transaction(() => {
		const changes = db.run(
			`INSERT INTO receipts (chain_id, contract, payer, order_id, user, credits)
			VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
			order.chainId,
			order.contract.toLowerCase(),
			order.payer.toLowerCase(),
			order.orderId.toLowerCase(),
			user,
			order.credits
		);
		if (changes === 0) return false; // already credited
		setCredits(db, user, credits(db, user) + BigInt(order.credits));
		return true;
	});
}
```

用户偶尔会在付款后直接关掉页面，或在另一台设备上付款。建议在登录及每次查询余额时，调用 `GET /v1/orders?product=acme/app&user=0x…` 拉取订单并补发已确认的积分包（[`node/sub3.mjs`](https://sub3.dev/examples/node/sub3.mjs) 中的 `syncPacks` 即为此逻辑）。积分数量为十进制字符串，请用 `BigInt` 处理，不要用 `Number`。

## 7. 正式上线

沙箱与正式环境是两套完全隔离的网络，站点、API、合约与会话互不互通。数据不会自动迁移，上线只需在正式环境重新执行第 1 步并切换环境变量。

1. **沙箱端到端验证。** 登录并用测试 USDC 走通所有商品购买、权限校验与积分发放。若需无钱包自动化测试，可将后端指向 [`testing/fake-sub3.mjs`](https://sub3.dev/examples/testing/fake-sub3.mjs) 提供的模拟接口（[用法](https://sub3.dev/examples/testing/README.md)）。
2. **在正式环境创建同名商户 ID 与产品。** 打开[正式环境控制台](%PRODUCTION_SITE%/dashboard)，注册同一个商户 ID，并使用完全一致的产品标识和商品标识重建产品（此处需支付真实 US$20）。
3. **切换环境配置。** 将 `SUB3_ENVIRONMENT` 设为 `production`，应用会自动从 `%SANDBOX_SITE%` 切到 `%PRODUCTION_SITE%`，业务代码无需修改。务必通过 HTTPS 提供服务，并将正式域名设为 token 的 audience（`APP_ORIGIN`）。登录只对该确切 origin 生效：预览 URL、`workers.dev` 与自定义域名分属不同 origin，上线后请只保留唯一入口，关闭或重定向其余域名。
4. **保持环境隔离。** 切勿让沙箱与正式环境共用会话、账本或数据库，防止测试订单解锁正式权益。
5. **验收 Logo**：从正式环境网站触发登录，确认收银台/登录页展示正常。

## 下一步

- [技术规范](https://sub3.dev/spec)：已定稿的合约、API 与托管页面协议，所有集成均以此为准。
- [llms.txt](https://sub3.dev/llms.txt)：面向 AI 编程助手的单文件集成手册，含完整 API 参考。
- [Node 示例](https://sub3.dev/examples/node/README.md)：开箱即跑的示例应用，覆盖登录、会员、永久商品与积分包。
- [Cloudflare 示例](https://sub3.dev/examples/cloudflare/README.md)：基于 Workers 与 Durable Object 账本的同款示例。
- [无钱包测试](https://sub3.dev/examples/testing/README.md)：供后端集成测试使用的模拟 sub3 API。
- [自动购买的智能体](https://sub3.dev/examples/agent/README.md)：预览功能，演示带钱包的 Agent 如何在积分耗尽时通过 x402 链接自主充值。
- [全部示例文件](https://sub3.dev/examples.txt)，以及 React、Vue、Svelte、Next.js 等框架的[代码组织参考](https://sub3.dev/examples/frameworks.md)。
