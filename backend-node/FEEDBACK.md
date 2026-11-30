# Feedback contact

The authenticated Settings contact read is `GET /v1/feedback/contact`. It follows
the existing GET authentication policy and exact trusted-origin CORS rules, with
no query parameters or request body. Responses are never cached:

- `{status:"unavailable"}` when the contact row is absent, unset or invalid.
- `{status:"ready",href:"mailto:<encoded-mailbox>?subject=Sayrove%20feedback"}`
  when an application owner has configured a valid recipient.

The contact migration is `0011_feedback_contact` (current extension head is
`0012_quiz_context`). Its independent global
`lm_feedback_contacts` table has the single key `feedback`, a nullable `email`
and a configuration timestamp. The migration seeds only a NULL recipient.
It does not create learner records, tenants or preferences. Existing `0010`
Quiz review state is preserved.

There is no public contact update, admin or send-mail route. Operators can
configure the recipient through their existing trusted database administration;
users only receive the validated mail link. Settings displays a Send feedback
label rather than the address. The user's mail application handles the draft.

After the owner supplies their future mailbox, use a parameterized statement
through that existing database administration connection, binding `$1` to the
owner-approved address (or NULL to disable the link):

```sql
UPDATE lm_feedback_contacts
SET email = $1, updated_at = CURRENT_TIMESTAMP
WHERE key = 'feedback';
```

Do not put a guessed recipient in migrations or per-user settings. Migration
`0011` follows `0010_quiz_review`; migrate the complete chain before updating
the Beta 92 clients. Keep the recipient NULL until the owner supplies it.

Validation accepts a single common ASCII mailbox up to 254 characters, with a
1–64-character dot-separated local part containing letters, digits, underscore,
plus or hyphen. Domain labels contain 1–63 letters/digits/internal hyphens, and
the final label contains 2–63 letters. Whitespace, controls, CR/LF, display names,
address lists, URI/header delimiters and unsupported international/quoted forms
return unavailable. The entire validated mailbox is percent-encoded once; the
subject is fixed. No database fields, invalid address or diagnostic details are
included in unavailable responses.
