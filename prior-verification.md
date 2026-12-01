## Local verification against main

**Item 28 at `18df1464e4`**. Checks ran locally, sequentially, with up to two test workers. Failure comparisons used `origin/main` at `a0a3895a10`.

| Package | Result |
| --- | --- |
| Web | Renderer build and typecheck passed. Lint had 314 warnings and zero errors. 5,528 tests passed. All nine failed tests and five unhandled errors matched main. |
| iPhone | 1,894 tests passed. The four existing draft timeouts, one React Native Flow parsing error, and ten typecheck diagnostics reproduced. All 58 focused tests passed. Lint had 357 warnings and zero errors. |
| Contracts, shared, client-runtime | All 508, 1,000, and 1,803 tests passed respectively. Lint passed for all three. Client-runtime typecheck passed. The contracts and shared typecheck diagnostics matched main. |
| Desktop | 4 failed , 1411 passed , 46 skipped (1461). The four failing assertions and two typecheck diagnostics matched main. Lint passed. |
| Packaging and marketing | 337 packaging tests passed. The Windows cross-architecture probe failure and packaging typecheck diagnostics matched main. Lint passed. All 26 generated icon assets verified, and Marketing’s Astro check passed. |
| Server | 6,179 passed, 53 failed, 10 skipped. Of the failures, 52 reproduced on main. The relay status test hit a loopback HTTP transport error on the full PR run. The complete 196-test router file then passed on the same SHA. Server typecheck and lint diagnostics matched main. |

The final production iOS fingerprint exactly matches build 21 at `095b106bf1d64044cf7518a2847169d0280df58b`. The Expo config still reads its build-21 asset manifest and selects only the production icon. The disposable simulator was deleted.
