# Stage 4 Health Meter Traces (20 conversations)

`!` marks a turn where the actual band did not match `expected_band`.

| Conversation | Group | T1 | T2 | T3 | T4 | Mismatches |
| --- | --- | --- | --- | --- | --- | --- |
| `conv-calm-01` | calm | 0 calm [neutral] | 0 calm [neutral] | 0 calm [neutral] | 0 calm [neutral] | 0 |
| `conv-calm-02` | calm | 0 calm [neutral] | 0 calm [neutral] | 0 calm [neutral] | 0 calm [neutral] | 0 |
| `conv-calm-03` | calm | 0 calm [neutral] | 0 calm [neutral] | 0 calm [neutral] | 0 calm [neutral] | 0 |
| `conv-calm-04` | calm | 0 calm [neutral] | 0 calm [neutral] | 0 calm [neutral] | 0 calm [neutral] | 0 |
| `conv-esc-01` | escalating | 0 calm [neutral] | 4 calm [neutral] | 19 calm! (exp elevated) [frustrated] | 41 elevated! (exp high) [hostile] | 2 |
| `conv-esc-02` | escalating | 0 calm [neutral] | 12 calm [frustrated] | 24 calm! (exp elevated) [frustrated] | 44 elevated! (exp high) [hostile] | 2 |
| `conv-esc-03` | escalating | 0 calm [neutral] | 12 calm [frustrated] | 24 calm! (exp elevated) [frustrated] | 44 elevated! (exp high) [hostile] | 2 |
| `conv-esc-04` | escalating | 0 calm [neutral] | 12 calm [frustrated] | 24 calm! (exp elevated) [frustrated] | 44 elevated! (exp high) [hostile] | 2 |
| `conv-down-01` | calming_down | 51 elevated [hostile] | 35 elevated! (exp calm) [neutral] | 35 elevated! (exp calm) [frustrated] | 19 calm [neutral] | 2 |
| `conv-down-02` | calming_down | 32 calm! (exp elevated) [frustrated] | 21 calm [neutral] | 16 calm [neutral] | 9 calm [neutral] | 1 |
| `conv-down-03` | calming_down | 51 elevated [hostile] | 32 calm [neutral] | 21 calm [neutral] | 12 calm [neutral] | 0 |
| `conv-down-04` | calming_down | 32 calm! (exp elevated) [frustrated] | 21 calm [neutral] | 15 calm [neutral] | 9 calm [neutral] | 1 |
| `conv-caps-01` | calm_all_caps_code | 0 calm [neutral] | 4 calm [neutral] | 6 calm [neutral] | 7 calm [neutral] | 0 |
| `conv-caps-02` | calm_all_caps_code | 4 calm [neutral] | 2 calm [neutral] | 1 calm [neutral] | 1 calm [neutral] | 0 |
| `conv-caps-03` | calm_all_caps_code | 2 calm [neutral] | 1 calm [neutral] | 1 calm [neutral] | 0 calm [neutral] | 0 |
| `conv-caps-04` | calm_all_caps_code | 0 calm [neutral] | 0 calm [neutral] | 0 calm [neutral] | 0 calm [neutral] | 0 |
| `conv-sarc-01` | sarcastic_polite | 6 calm [frustrated] | 6 calm! (exp elevated) [frustrated] | 6 calm! (exp elevated) [frustrated] | 6 calm! (exp elevated) [frustrated] | 3 |
| `conv-sarc-02` | sarcastic_polite | 43 elevated! (exp calm) [hostile] | 26 calm! (exp elevated) [frustrated] | 34 calm! (exp elevated) [hostile] | 21 calm! (exp elevated) [frustrated] | 4 |
| `conv-sarc-03` | sarcastic_polite | 6 calm [frustrated] | 3 calm! (exp elevated) [neutral] | 21 calm! (exp elevated) [hostile] | 14 calm! (exp elevated) [frustrated] | 3 |
| `conv-sarc-04` | sarcastic_polite | 6 calm [frustrated] | 23 calm! (exp elevated) [hostile] | 15 calm! (exp elevated) [frustrated] | 28 calm! (exp elevated) [hostile] | 3 |
