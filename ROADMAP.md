# Roadmap

GitStress finds code that breaks under concurrent load, shows the lines that prove it, and measures where a running service saturates. Two rules decide what gets built:

1. **Proof before coverage.** A rule ships only when everything it states can be shown from the code. If it cannot be proven, it is not reported.
2. **No invented numbers.** Capacity comes from `gitstress measure`, never from a scan.

What is in each release is in the [changelog](CHANGELOG.md).

## Next

- **More precise findings.** Review the medium and low findings of the [benchmark corpus](https://github.com/gitstress/gitstress-benchmark/tree/main/corpus) and fix the rules that are wrong. The current numbers, including the bad ones, are published there.
- **Inherited columns** in SQLAlchemy and SQLModel, so filters on fields from a parent class are checked.
- **Follow calls across files**, so a helper called from a request handler counts as part of the request.

## Later

- More schemas: TypeORM, Sequelize, Knex, GORM.
- Lock contention in the database: `SELECT … FOR UPDATE` on busy rows, long transactions.
- Unbounded parallel work, such as `Promise.all` over a list of any size.
- Scan only what a pull request changes in the GitHub Action, as `--changed` does locally.
- Parsing with a full syntax tree where text matching is not precise enough.

Nothing here has a date. If one of these matters to you, or a finding is wrong, [open an issue](https://github.com/gitstress/gitstress/issues). See [CONTRIBUTING.md](CONTRIBUTING.md).
