# Security Policy

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Use GitHub private vulnerability reporting: open the **Security** tab of this repository and choose **Report a vulnerability**. Only the maintainers can see the report.

Include the Lair version, your operating system, the steps to reproduce and what an attacker could do. Please remove tokens, passwords and personal data from logs and screenshots.

## What to expect

| Step | Target |
|---|---|
| We confirm that we received the report | within 7 days |
| We tell you our first assessment | within 14 days |
| Fix or mitigation for a confirmed issue | within 90 days |

Lair is maintained by a very small team. If we expect to miss a date, we will say so in the report thread. Please give us up to 90 days before you publish details.

## Supported versions

Only the latest released version receives security fixes.

## In scope

Examples: running commands or reading files without the approval Lair is supposed to ask for, bypassing authentication on remote, web or phone connections, exposure of stored credentials, and tampering with the update process.

Problems in third-party agent CLIs or services should be reported to their vendors.
