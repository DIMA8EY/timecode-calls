/** Тарифы. Цены и лимиты задаются здесь, на сервере: браузеру цену не доверяем. */
export type PlanId = "start" | "growth" | "team";
export type Plan = { id: PlanId; name: string; price: number; minutes: number; managers: number };

/**
 * Лимит — в минутах распознанного аудио, а не в числе звонков: себестоимость STT и разбора
 * растёт вместе с длительностью, а не с количеством файлов (недозвон почти бесплатен,
 * долгий разговор — нет). Цифры подобраны так, чтобы при себестоимости ≈0,87₽/мин
 * (смесь из недозвонов и качественных разговоров) маржа была не ниже 70%.
 */
export const PLANS: Plan[] = [
  { id: "start", name: "Старт", price: 30000, minutes: 6000, managers: 10 },
  { id: "growth", name: "Рост", price: 60000, minutes: 15000, managers: 25 },
  { id: "team", name: "Команда", price: 100000, minutes: 30000, managers: 50 },
];
export const planById = (id: unknown): Plan | undefined => PLANS.find((p) => p.id === id);

/** Пробный режим: 100 минут распознанного аудио, 5 завершённых тренировок за всё время и до 10 сотрудников. */
export const TRIAL = { minutes: 100, trainerCalls: 5, managers: 10 };
/** Один платёж оплачивает 30 дней. */
export const PERIOD_MS = 30 * 24 * 3600 * 1000;
