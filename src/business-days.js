const SA_TIME_ZONE = "Africa/Johannesburg";

function southAfricanDate(value) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: SA_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date(value));

  const get = type => parts.find(part => part.type === type).value;

  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day"))
  };
}

export async function calculateArtistMaturityDate(env, paidAt, workingDays = 5) {
  if (!env?.DB || !Number.isInteger(workingDays) || workingDays < 1) {
    throw new Error("Invalid business-day calculation input.");
  }

  const date = southAfricanDate(paidAt);

  // Use UTC arithmetic to advance calendar dates without DST ambiguity.
  const cursor = new Date(Date.UTC(date.year, date.month - 1, date.day));
  let counted = 0;

  while (counted < workingDays) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);

    const weekday = cursor.getUTCDay();
    if (weekday === 0 || weekday === 6) continue;

    const calendarDate = cursor.toISOString().slice(0, 10);

    const holiday = await env.DB.prepare(`
      SELECT 1
      FROM non_business_days
      WHERE calendar_date = ?
      LIMIT 1
    `).bind(calendarDate).first();

    if (holiday) continue;

    counted++;
  }

  // Midnight in South Africa is 22:00 UTC on the preceding day.
  const maturityUtc = new Date(cursor.getTime() - 2 * 60 * 60 * 1000);
  return maturityUtc.toISOString().slice(0, 19).replace("T", " ");
}
