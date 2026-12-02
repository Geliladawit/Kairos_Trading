# AI / library disclosure

- **AI tools:** Devin and Claude. They were used to scaffold the engine,
  tests, replay runner, React panel, and these notes.
- **Libraries:** React 18 + Vite 5 (UI), TypeScript 5 (strict), Vitest 2
  (tests), tsx (CLI runner), Node.js built-ins for replay I/O. No
  trading/exchange libraries; the mock adapter is hand-written.
- **Validation:** `npm test` (52 tests across T1–T6), `npm run typecheck`,
  `npm run replay`, and `npm run build`.
