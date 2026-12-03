# Pre-Phase-3 reference handlers

These are frozen copies from commit `cbb43bec648fd3f598a58288dc945bdc1b921455`.
Paths below this directory are relative to that commit's `cdk/lambda/`.
Do not edit these copies. Add route coverage in the adjacent case files.

Run `npx jest equivalence` from `cdk`. Each case supplies an event and one
row array per executed SQL query, in order (instructor/admin preflight role
queries are scripted by the runner). SDK responses are ordered by command.
Fragments only count when executed as queries, not when interpolated. The
runner checks that both implementations consume the whole script and emit the
same response, SQL and SDK calls.
