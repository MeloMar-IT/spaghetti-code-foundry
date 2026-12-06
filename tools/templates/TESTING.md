# Testing

How we write tests here. People and coding agents follow these rules.

## How to run one test file

Keep the line for this project and delete the others.

- vitest: `npx vitest run <file>`
- jest: `npx jest <file>`
- pytest: `pytest <file>`
- Go (a package): `go test ./<folder>`
- Gradle: `./gradlew test --tests <Class>`
- Maven: `mvn test -Dtest=<Class>`

## Rules

- Test the details in small unit tests: call the function, with no server, process or real repository.
- Keep end-to-end tests few.
- Use fakes and a fake clock instead of real processes and fixed waits.
- Wait for the event you expect, never for a fixed time.
- A test that checks timing uses a generous limit or a fake clock.
- Before you raise a timeout, run the failing test file alone. If it passes alone, it is load, not code.

## Time budget

Each test file should pass alone within 20 seconds.

When a file needs more, make it faster, or add a comment line in the file that gives the reason:

```
// test-budget: starts a real database once
```

In Python the comment line starts with `#`.

## Setup and cleanup

- Build expensive setup once per file, not in every test.
- Tests never write to the real home folder, Keychain or user settings. Use a temporary home folder and fakes.
- Stop every process a test starts, also when the test fails.
