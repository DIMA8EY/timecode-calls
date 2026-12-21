/** Тарифы. Цены и лимиты задаются здесь, на сервере: браузеру цену не доверяем. */
export type PlanId = "start" | "growth" | "team";
export type Plan = { id: PlanId; name: string; price: number; minutes: number; trainerMinutes: number; managers: number };
export const BILLING_PERIODS = [
  { months: 1, discountPercent: 0 },
  { months: 6, discountPercent: 15 },
  { months: 12, discountPercent: 30 },
] as const;

export function planPeriodQuote(plan: Plan, months: number) {
  const period = BILLING_PERIODS.find((item) => item.months === months);
  if (!period) throw new Error("Неизвестный период тарифа");
  const regularTotal = plan.price * period.months;
  const total = Math.round(regularTotal * (1 - period.discountPercent / 100));
  return {
    months: period.months,
    discountPercent: period.discountPercent,
    monthlyPrice: Math.round(plan.price * (1 - period.discountPercent / 100) * 100) / 100,
    regularTotal,
    total,
    savings: regularTotal - total,
  };
}

/**
 * Лимит — в минутах распознанного аудио, а не в числе звонков: себестоимость STT и разбора
 * растёт вместе с длительностью, а не с количеством файлов (недозвон почти бесплатен,
 * долгий разговор — нет). Цифры подобраны так, чтобы при себестоимости ≈0,87₽/мин
 * (смесь из недозвонов и качественных разговоров) маржа была не ниже 70%.
 */
export const PLANS: Plan[] = [
  { id: "start", name: "Старт", price: 29990, minutes: 6000, trainerMinutes: 100, managers: 10 },
  { id: "growth", name: "Рост", price: 59870, minutes: 15000, trainerMinutes: 250, managers: 25 },
  { id: "team", name: "Команда", price: 99499, minutes: 30000, trainerMinutes: 500, managers: 50 },
];
export const planById = (id: unknown): Plan | undefined => PLANS.find((p) => p.id === id);

/** Пробный режим: независимые квоты анализа и тренажёра, до 10 сотрудников. */
export const TRIAL = { minutes: 100, trainerMinutes: 10, managers: 10 };
/** Один платёж оплачивает 30 дней. */
export const PERIOD_MS = 30 * 24 * 3600 * 1000;
