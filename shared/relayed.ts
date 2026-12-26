// What hydra wraps a worker's last words in when it passes them to the session that spawned it, and those words alone, for a person's eyes.

/** `ended`: how the worker's turn ended. */
export const relayed = (worker: string, ended: string, words: string): string =>
  `[last message from ${worker}, relayed by hydra: it ${ended}, so it may not be finished] ${words}\n\nTo answer it: send_to_thread(target="${worker}").`

/** The worker's words in a relay; any other text as it is. */
export const wordsOf = (text: string): string =>
  /^\[last message from \S+, relayed by hydra: [^\]]*\] ([\s\S]*?)\n\nTo answer it: send_to_thread\(target="[^"]*"\)\.$/.exec(text)?.[1] ?? text
