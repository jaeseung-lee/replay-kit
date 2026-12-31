// How a program that visits sites says so: by a name, or by an address to read
// about it. No browser that a person uses has either. Cubot makes phones.
const BOT =
  /(?<!\bcu)bot(?![a-z])|robots?\.txt|crawl|spider|slurp|headless|lighthouse|bingpreview|compatible;|https?:\/\/|\bgoogle-|-google\b|^google$/i;

/**
 * Whether the visitor says it is no person: a search engine, an AI's reader, a
 * browser that a test drives. One that calls itself an ordinary browser passes.
 */
export const isBot = (userAgent: string): boolean => BOT.test(userAgent);
