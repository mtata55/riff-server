export interface KnockKnockJoke {
  id: string;
  setup: string;
  punchline: string;
}

export const jokes: KnockKnockJoke[] = [
  { id: 'git', setup: 'Git', punchline: "Git out of here, I'm still rebasing!" },
  { id: 'cache', setup: 'Cache', punchline: 'Cache me outside, how bout dat?' },
  { id: 'ssh', setup: 'SSH', punchline: "SSH! Nobody's supposed to know I'm here!" },
  { id: 'sudo', setup: 'Sudo', punchline: 'Sudo make me a sandwich.' },
  { id: '404', setup: '404', punchline: '404 who? Exactly.' },
];

export function pickRandomJoke(): KnockKnockJoke {
  return jokes[Math.floor(Math.random() * jokes.length)];
}
