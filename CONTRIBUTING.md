# Contributing

Thank you for helping. Issues with a clear description (what you did, what you expected, what happened) are as
welcome as pull requests.

## Contributor licence agreement

leadfair is published under the AGPL-3.0 and also offered under a commercial licence. To keep that possible, every
outside contribution needs a signed contributor licence agreement (CLA) before it can be merged. With the CLA you keep
the copyright of your contribution and give the author the right to publish it under both licences. A pull request
that needs the CLA says so in a comment.

## Set up

You need Node 26, pnpm 12 (`corepack enable`) and Docker. See the quick start in the [README](README.md) and
[docs/development.md](docs/development.md) for the database, the phone app and the slower test suites.

## Before you open a pull request

```bash
pnpm typecheck        # strict TypeScript over the whole repository
pnpm test:unit        # unit tests, no setup needed
pnpm test:int         # integration tests (needs the Postgres from pnpm db:up)
pnpm trace:gate       # every cited REQ, TST, SPEC, ADR, XG and ARCH id exists
pnpm trace:arch       # docs/requirements/architecture.sdoc matches the code, every built requirement has a unit
pnpm gate:stories     # story gate over the JUnit files in the repository root
```

- Write the test first when you change behaviour. Name the requirement or story you prove in the test name, for
  example `test("US-208/AC2 a second scan of the same person offers the open conversation", ...)`.
- A new requirement or story goes into `docs/requirements/*.sdoc`. Then run `pnpm trace:sync` and
  `pnpm trace:stories-sync` and commit the generated files in `requirements/`.
- A decision that changes the architecture gets an ADR in `docs/adr` (template in `docs/adr/README.md`).
- Comments say why, not what. Do not reference tickets or people.
- Keep pull requests small and about one thing. CI must be green. On pull requests the story gate only reports.

## Releases

The maintainer tags `vX.Y.Z` when `CHANGELOG.md` and the version in `package.json` agree. The release workflow runs
all tests first.
