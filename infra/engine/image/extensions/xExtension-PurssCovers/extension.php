<?php
declare(strict_types=1);

/*
 * FreshRSS reads an entry's picture from `media:thumbnail` only, and podcasts give an episode's own cover as `itunes:image`.
 * An RSS item with such a cover, a file to play and no thumbnail gets the cover as its thumbnail. The address ends in #purss-cover, so that
 * PURSS (packages/freshrss/src/normalize.ts) knows the picture the engine then adds to the entry's text from the publisher's own.
 *
 * FreshRSS also drops how long an attachment plays (`itunes:duration`, `media:content duration`). The length the feed gives an entry's
 * file is kept as the entry's `purss_duration` attribute and handed out at the end of its text as <data class="purss-duration" value="N">.
 * The attribute is set after FreshRSS has taken the entry's hash, so an unchanged entry still counts as unchanged on the next fetch.
 */
final class PurssCoversExtension extends Minz_Extension {
	private const MARK = '#purss-cover';
	private const DURATION = 'purss_duration';
	/** A day: longer is not an episode's length. */
	private const DURATION_MAX = 86400;

	/** The feed last parsed, and its files and how long they play, by address. FreshRSS reads one feed at a time. */
	private static ?FreshRSS_Feed $feed = null;
	/** @var array<string,int> */
	private static array $durations = [];

	#[\Override]
	public function init(): void {
		parent::init();
		$this->registerHook(Minz_HookType::SimplepieAfterInit, [self::class, 'passCovers']);
		$this->registerHook(Minz_HookType::SimplepieAfterInit, [self::class, 'noteDurations']);
		$this->registerHook(Minz_HookType::EntryBeforeInsert, [self::class, 'keepDuration']);
		$this->registerHook(Minz_HookType::EntryBeforeDisplay, [self::class, 'showDuration']);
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

	/** Runs after passCovers: reading the attachments fixes them, the thumbnail included. */
	public static function noteDurations(FreshRSS_SimplePieCustom $simplePie, FreshRSS_Feed $feed, bool $result): void {
		self::$feed = $feed;
		self::$durations = [];
		if (!$result) {
			return;
		}
		foreach ($simplePie->get_items() as $item) {
			// The same reading of the attachments FreshRSS makes (Feed::loadEntries), so the addresses match the entry's.
			foreach ($item->get_enclosures(excludeMediaGroupAlternatives: true) as $enclosure) {
				$link = $enclosure->get_link();
				$seconds = $enclosure->get_duration();
				if (is_string($link) && $link !== '' && is_int($seconds) && $seconds > 0 && $seconds <= self::DURATION_MAX) {
					self::$durations[$link] = $seconds;
				}
			}
		}
	}

	public static function keepDuration(FreshRSS_Entry $entry): FreshRSS_Entry {
		// Only an entry of the feed just parsed: others (another kind of feed, an import) have no lengths here.
		if (self::$feed === null || $entry->feed() !== self::$feed) {
			return $entry;
		}
		$entry->hash();	// taken first, so the attribute is no part of it
		foreach ($entry->attributeArray('enclosures') ?? [] as $enclosure) {
			$url = is_array($enclosure) ? ($enclosure['url'] ?? null) : null;
			if (is_string($url) && isset(self::$durations[$url])) {
				$entry->_attribute(self::DURATION, self::$durations[$url]);
				break;
			}
		}
		return $entry;
	}

	public static function showDuration(FreshRSS_Entry $entry): FreshRSS_Entry {
		$seconds = $entry->attributeInt(self::DURATION);
		if ($seconds !== null && $seconds > 0) {
			$entry->_content($entry->content(false) . '<data class="purss-duration" value="' . $seconds . '"></data>');
		}
		return $entry;
	}
}
