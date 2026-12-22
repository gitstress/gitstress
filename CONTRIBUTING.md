# Contributing

## Report a wrong finding

This is the most useful thing you can send. [Open an issue](https://github.com/gitstress/gitstress/issues) with:

- the finding as printed, including the rule id in brackets,
- the code it points at, or a link to it,
- why it is wrong, or why it cannot matter there.

Every confirmed mistake becomes a test, so it does not come back.

## Change the code

Needs Node.js 20 or later.

```bash
npm install
npm test          # must pass
npm run cli -- .  # run the CLI from source
npm run build     # writes dist/
```

The rules are in `src/truth/rules/`. A new or changed rule needs, in `test/scan_rules_more_test.ts`:

- code it must report, with the exact line,
- code that looks similar and must stay silent.

State in `facts` only what the code proves. Everything else belongs in `assumptions`. Rule texts are in `src/truth/rules/catalog.ts`; after changing one, run `npm run docs`.

For a large change, open an issue first. By contributing you agree that your work is released under the [Apache License 2.0](LICENSE).
