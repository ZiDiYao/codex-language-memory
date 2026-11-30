/** Only application-owned configuration can supply the feedback recipient. */
export function feedbackContact(email) {
  if (typeof email !== 'string' || email.length > 254 || !/^[\x21-\x7e]+$/.test(email))
    return { status: 'unavailable' };
  const parts = email.split('@');
  if (parts.length !== 2) return { status: 'unavailable' };
  const [local, domain] = parts, labels = domain.split('.');
  if (!local || local.length > 64 || !/^[A-Za-z0-9_+-]+(?:\.[A-Za-z0-9_+-]+)*$/.test(local)
      || labels.length < 2 || !/^[A-Za-z]{2,63}$/.test(labels.at(-1))
      || labels.some(label => !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label)))
    return { status: 'unavailable' };
  return { status: 'ready', href: `mailto:${encodeURIComponent(email)}?subject=Sayrove%20feedback` };
}

export async function readFeedbackContact(pool) {
  const row = (await pool.query("SELECT email FROM lm_feedback_contacts WHERE key='feedback'")).rows[0];
  return feedbackContact(row?.email);
}
