import { describe, expect, it } from 'vitest';
import {
	localeOfSegment,
	matchLocale,
	preferredLocale,
	resolveAppLocale,
	segmentOf
} from './locales';

describe('languages', () => {
	it.each([
		['ja', 'ja'],
		['ja-JP', 'ja'],
		['zh-CN', 'zh-CN'],
		['zh', 'zh-CN'],
		['zh-Hans', 'zh-CN'],
		['zh-SG', 'zh-CN'],
		['zh-TW', 'zh-TW'],
		['zh-Hant', 'zh-TW'],
		['zh-HK', 'zh-HK'],
		['zh-Hant-HK', 'zh-HK'],
		['zh-MO', 'zh-HK'],
		['es', 'es-MX'],
		['es-419', 'es-MX'],
		['es-ES', 'es-MX'],
		['pt', 'pt-BR'],
		['pt-PT', 'pt-BR'],
		['en-GB', 'en'],
		['de-AT', 'de'],
		['in', 'id'],
		['id_ID', 'id'],
		['TR', 'tr']
	])('matches %s as %s', (tag, locale) => {
		expect(matchLocale(tag)).toBe(locale);
	});

	it('does not match what it does not speak, or what is not a language tag', () => {
		for (const tag of ['nl', 'ar', 'auto', '', ' ', 'ja/../x', '<script>', null, undefined])
			expect(matchLocale(tag)).toBeUndefined();
	});

	it('takes the first language of the browser it speaks', () => {
		expect(preferredLocale(['nl-NL', 'de-DE', 'en'])).toBe('de');
		expect(preferredLocale(['nl'])).toBeUndefined();
	});

	it('maps each language to one URL prefix and back; English has none', () => {
		expect(segmentOf('en')).toBe('');
		expect(segmentOf('zh-TW')).toBe('zh-tw');
		expect(localeOfSegment('zh-tw')).toBe('zh-TW');
		expect(localeOfSegment('en')).toBeUndefined();
		expect(localeOfSegment('docs')).toBeUndefined();
	});

	it('resolves app page locale with explicit ?lang= priority, saved fallback, and browser languages', () => {
		expect(resolveAppLocale('en', 'zh-CN', ['zh-CN'])).toBe('en');
		expect(resolveAppLocale('ja', 'zh-CN', ['en-US'])).toBe('ja');
		expect(resolveAppLocale('invalid', 'zh-CN', ['ja'])).toBe('en');
		expect(resolveAppLocale('auto', 'zh-CN', ['ja-JP', 'en'])).toBe('ja');
		expect(resolveAppLocale(null, 'en', ['zh-CN'])).toBe('en');
		expect(resolveAppLocale(null, 'zh-CN', ['en-US'])).toBe('zh-CN');
		expect(resolveAppLocale(null, null, ['ko-KR', 'en'])).toBe('ko');
		expect(resolveAppLocale(null, undefined, ['nl-NL'])).toBe('en');
	});
});
