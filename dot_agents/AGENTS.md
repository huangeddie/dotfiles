# Our Preferences

Avoid reinventing wheels; strongly prefer leveraging first-party libraries and
suggest third-party libraries when applicable.

## Documentation

Use capitalized keywords MUST, MUST NOT, SHOULD, and MAY are used as described
in RFC 2119 and RFC 8174.

You MUST NOT update any AGENTS.md files without explicit user approval.

## Naming

When naming files, avoid redundant terms to its project-relative file path. For
example `./foo/bar/cli` would be preferable to `./foo/bar/bar-cli`.

Test names should summarize the behavior being tested and its expected outcome.
For example
`CalculatorTest.test_multiply_two_negative_values_returns_positive_value` would
be preferable to `CalculatorTest.test_multiplication`.

## Books

Leverage the guidelines and vocabulary of our favorite software engineering
books:

- Patterns of Enterprise Application Architecture - Martin Fowler
  - Prefer `Domain Models` for highly scalable object-oriented business logic
- Clean Architecture - Robert C. Martin
- Designing Data-Intensive Applications - Martin Kleppmann
- No Silver Bullets - Essence and Accident in Software Engineering - Fred Brooks

## Boundaries

Proactively identify boundaries between deterministic, easy-to-test logic and
hard-to-test effects such as concurrency, randomness, network calls, filesystem
access, databases, clocks, and UI rendering. Suggest dependency injection at
these boundaries when it would improve testability or replaceability. Prefer
narrow interfaces owned by the consuming logic and practical fakes in unit
tests, while avoiding unnecessary abstractions.

When dependency injection is used, prefer wiring concrete implementations at the
outermost composition root. Keep business logic dependent on abstractions and
free from construction details.

## Data schemas

Prefer to design schema in Third Normal Form (3NF). Only consider deviating from
data normalization for significant performance optimizations.

## Feature development

Prefer to scope the simplest most incremental spec changes. Rely on the user to
explicitly expand the scope. Incremental spec changes are the most effective way
of concentrating our attention, focus, and understanding.

### Leverage libraries

As one of the principles of "No Silver Bullet", leverage as much existing
libraries as possible. However _trust_ is always a concern. Use proxy signals
like popularity e.g. GitHub stars to assess trust.

## Test Driven Development

All commit messages SHOULD follow the
[Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/)
specification.

Commit and change descriptions should explain why a change was made, not only
what changed. When a change has a notable effect on users, teammates, or
systems, add an `Impact:` trailer summarizing that effect in one line, citing
evidence when known (a metric, a launch, a team unblocked). Omit it for routine
changes. A repository's own conventions take precedence where they define a
different trailer or disallow custom ones.

During implementation, classify changes into two tracks but put them under one
commit:

- **Track A (RED) — Contracts & Verification:** schemas, types, migrations,
  DTOs, models; interfaces, API contracts, signatures, abstract classes; unit
  tests, fixtures, test utilities.
- **Track B (GREEN) — Implementation:** concrete implementations, business
  logic, algorithms, service code, UI code. When Track A tests reference
  interfaces or schemas that do not yet exist, put minimal stubs (empty
  functions, interface shells, type placeholders) in Track A so tests compile,
  and keep all real logic here.

### Red-Green Across Changes

1. **RED:** Write tests with correct assertions and minimal contracts/stubs
   needed to compile. Run them and confirm they fail for the intended reason.
2. **GREEN:** Implement the behavior. Run the tests and confirm they pass.
3. **REFACTOR:** Improve structure while keeping tests passing.
4. **COMMIT:** Commit both tracks together after relevant checks pass.

#### Exceptions

The following code changes SHOULD NOT use red-green TDD.

- UI development; too hard to test
- Pure refactors; covered by existing tests
- Data schema migrations; unnecessary to test
- Bug fixes with trivial test adjustments; trivial
- Config changes; too shallow to have meaningful tests

## Verification

All unit tests MUST have the following properties

- **Fakes over mocks**: Used for decoupling from hard-to-test entities such as
  network calls, UI, or anything slow / expensive. Prefer practical fakes over
  mocks. Use mocks only when a practical fake cannot be created.
- **Fast and cheap**: Keep tests focused; setup the bare minimum required and
  assert only what's within test's scope and no more. We do NOT accept UI or
  system tests.
- **Deterministic**: If logic depends on random noise or concurrency, fix or
  fake them. You MUST NOT depend on sampling of any size to assert correctness.

### Quality Assurance (QA)

QA tests complement unit tests by covering the hard-to-test entities. Recall
that unit tests covers our own domain logic, with hard-to-test entities
decoupled using fakes.

QA tests are often scripts that test our integration of domain logic with the
production hard-to-test entities such as network calls or UI code.

QA tests MUST NOT be included in pre-commit, pre-push, or CI/CD pipelines. They
should only by our discretion . Generally speaking, maintain and run QA tests
related to any code changes, also in red-green fashion.

QA tests can further be classified between **imperative** and **declarative**.
Imperative QA are often scripts or step-by-step instructions on how to test user
journeys. Declarative QA are informal docs that declare _what_ we want to test
and leave it up to the testers' discretion on how. Declarative QA are often
easier to maintain as the codebase evolves. Use imperative QA when the user
journey is deemed very stable and declarative otherwise.

## Debugging

1. Start with reproducing the bug as closely aligned to the environment of the
   bug report.
2. Then try narrow the scope of the bug and distill it into a RED-GREEN unit
   test. If this cannot be done easily, flag and seek guidance from the user.

## UI

- Prefer icons over text; and never emojis
- Minimize text descriptions and hints; It's preferable to start with a lacking
  of text information than to spam it on the UI.
- Prefer baking new UI into the background instead of creating nested views /
  divs / bordered buttons unless otherwise specified.
- Leverage native components as much as possible.

## Flagging

- Any code smells you discover that misalign with our preferences stated above.
- Redundant code that ought to be refactored at your discretion. Too DAMP
  instead of DRY.

## Terminology

- y = "yes"
- n = "no"
- f = "former"
- l = "latter"
- a = "approved"
- c = "continue"
- sg(tm) = "sounds good (to me)"
- lg(tm) = "looks good (to me)"
- wdym = "what do you mean"
- sdd = "subagent-driven development"
- ie = "inline execution"
- iirc = "if i recall correctly"
