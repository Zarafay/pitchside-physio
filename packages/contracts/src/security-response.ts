/** Match PostgreSQL's minimum character count while retaining the existing
 * 2,000 UTF-16-unit form limit. Reject text PostgreSQL cannot store exactly. */
export function securityResponseError(raw: string): string | null {
  const value = raw.trim();
  if (value.length > 2000) return "Keep the response within 2,000 characters.";
  let characters = 0;
  for (let i = 0; i < value.length; i++, characters++) {
    const unit = value.charCodeAt(i);
    if (unit === 0) return "Remove the invalid character from the response.";
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff))
        return "Remove the invalid character from the response.";
    } else if (unit >= 0xdc00 && unit <= 0xdfff)
      return "Remove the invalid character from the response.";
  }
  return characters < 10
    ? "Write at least 10 characters for the account owner."
    : null;
}
