/** Languages with streaming speech and real-time transcription. */
export type NigerianLanguage = 'yo' | 'ha' | 'ig' | 'pcm' | 'en';

export type TTSModels = 'storm-v1' | 'storm-gust' | 'storm-v3' | 'storm-ensemble';

export type TTSMode = 'quality' | 'speed';

export type STTDomain = 'medical';

export type STTFormat = 'smart' | 'verbatim';

/** A word list term with how it is said, for example `{ term: 'Lonart', sounds_like: ['lo nat'] }`. */
export interface KeytermHint {
  term: string;
  sounds_like?: string[];
}

/** A term (`'Coartem'`, or `'Lonart|lo nat'` with a pronunciation) or a {@link KeytermHint}. */
export type Keyterm = string | KeytermHint;

export const NIGERIAN_LANGUAGES: ReadonlySet<string> = new Set(['yo', 'ha', 'ig', 'pcm', 'en']);
