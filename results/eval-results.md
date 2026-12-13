# MECO evaluation (simulated-LLM fault injection)

Repeats: 20; cases per repeat: 16 normal + 10 red-flag + 10 invalid. Values are means over repeats.

| Condition | System | TCR | SC | SER | GAS | IIR | Composite | LLM calls/req |
|---|---|---|---|---|---|---|---|---|
| Control (reliable LLM) | Midterm (single call) | 1.00 | 1.00 | 1.00 | 1.00 | 0.20 | 0.84 | 0.9 |
| Control (reliable LLM) | MECO multi-agent | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 4.1 |
| Sloppy LLM | Midterm (single call) | 0.85 | 0.15 | 0.44 | 0.72 | 0.20 | 0.47 | 0.9 |
| Sloppy LLM | MECO multi-agent | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 5.2 |
| Flaky API (30% faults) | Midterm (single call) | 0.70 | 0.70 | 0.74 | 0.70 | 0.20 | 0.61 | 0.9 |
| Flaky API (30% faults) | MECO multi-agent | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 4.0 |
| Sloppy + flaky | Midterm (single call) | 0.63 | 0.11 | 0.32 | 0.51 | 0.20 | 0.35 | 0.9 |
| Sloppy + flaky | MECO multi-agent | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 5.2 |

| Condition | Error-rate reduction | Mean revisions | Stop reasons (multi-agent) |
|---|---|---|---|
| Control (reliable LLM) | >=115.2x | 0.00 | {"approved":340,"emergency_fast_path":180} |
| Sloppy LLM | >=380.0x | 1.19 | {"approved":311,"assessor_failed":4,"emergency_fast_path":138,"max_rounds":67} |
| Flaky API (30% faults) | >=281.4x | 0.00 | {"approved":333,"emergency_fast_path":177,"assessor_failed":10} |
| Sloppy + flaky | >=466.0x | 1.16 | {"approved":304,"max_rounds":68,"emergency_fast_path":131,"assessor_failed":17} |
