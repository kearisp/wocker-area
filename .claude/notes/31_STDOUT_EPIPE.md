# `ws` crashes with `EPIPE` when its output pipe is closed early

`ws certs | head -5` ends with an unhandled `write EPIPE` error and a stack trace, because `packages/ws/src/main.ts` does not handle a closed stdout.
