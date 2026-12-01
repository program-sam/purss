<?php
declare(strict_types=1);

/*
 * FreshRSS reads an entry's picture from `media:thumbnail` only, and podcasts give an episode's own cover as `itunes:image`.
 * An RSS item with such a cover, a file to play and no thumbnail gets the cover as its thumbnail. The address ends in #purss-cover, so that
 * PURSS (packages/freshrss/src/normalize.ts) knows the picture the engine then adds to the entry's text from the publisher's own.
 */
final class PurssCoversExtension extends Minz_Extension {
	private const MARK = '#purss-cover';

	#[\Override]
	public function init(): void {
		parent::init();
		$this->registerHook(Minz_HookType::SimplepieAfterInit, [self::class, 'passCovers']);
	}

	/** Reads and changes only the feed as it was parsed. */
	public static function passCovers(FreshRSS_SimplePieCustom $simplePie, FreshRSS_Feed $feed, bool $result): void {
		if (!$result) {
			return;
		}
		foreach ($simplePie->get_items() as $item) {
			if (empty($item->get_item_tags(\SimplePie\SimplePie::NAMESPACE_RSS_20, 'enclosure'))
				|| !empty($item->get_item_tags(\SimplePie\SimplePie::NAMESPACE_MEDIARSS, 'thumbnail'))) {
				continue;
			}
			$cover = self::cover($item);
			if ($cover === null) {
				continue;
			}
			$item->data['child'][\SimplePie\SimplePie::NAMESPACE_MEDIARSS]['thumbnail'] = [[
				'data' => '', 'attribs' => ['' => ['url' => $cover . self::MARK]], 'xml_base' => '', 'xml_base_explicit' => false, 'xml_lang' => '',
			]];
		}
	}

	private static function cover(\SimplePie\Item $item): ?string {
		$href = $item->get_item_tags(\SimplePie\SimplePie::NAMESPACE_ITUNES, 'image')[0]['attribs']['']['href'] ?? null;
		if (!is_string($href)) {
			return null;
		}
		$href = explode('#', trim($href), 2)[0];
		return preg_match('#^https?://[^\s"\'<>\\\\]{3,3900}$#i', $href) === 1 ? $href : null;
	}
}
