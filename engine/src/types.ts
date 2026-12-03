/** Кто говорит. Разделение каналов даёт диаризацию бесплатно, если запись стерео. */
export type Speaker = "manager" | "client" | "unknown";

export type Line = {
  /** Секунда начала реплики от начала записи. */
  at: number;
  who: Speaker;
  text: string;
  /** Метка говорящего из распознавания (0/1), до определения ролей. */
  tag?: string;
};

export type Transcript = {
  /** Длительность записи в секундах. */
  duration: number;
  lines: Line[];
  /** Чем расшифровано — попадает в отчёт, чтобы источник был виден. */
  engine: string;
};

export type Verdict = "ok" | "warn" | "bad" | "na";

/** Пункт оценочной карты. Список фиксирован в коде: модель не может добавить свой. */
export type Criterion = {
  code: string;
  block: string;
  title: string;
  /** Вес в итоговой оценке. */
  weight: number;
  /** Что именно ищем — попадает в промпт. */
  looksFor: string;
};

export type Finding = {
  code: string;
  verdict: Verdict;
  /** Дословная цитата из расшифровки. Проверяется кодом, а не на слово. */
  quote: string;
  /** Секунда, где это прозвучало. null — если пункт не про конкретный момент. */
  at: number | null;
  /** Почему такой вердикт. */
  why: string;
  /** Проставляется защитой, если цитату не удалось подтвердить. */
  demoted?: string;
  /** Для bad и warn: готовая фраза, которую менеджер мог бы сказать вместо сделанного. */
  better?: string;
};

export type Scored = {
  score: number;
  max: number;
  byBlock: { block: string; got: number; max: number }[];
  counts: Record<Verdict, number>;
  /** Доля пунктов карты, по которым модель дала хоть какой-то вывод (включая «нет данных»). */
  answered: number;
  /** Количество применимых и подтверждённых пунктов, исключая na и снятые выводы. */
  evaluated: number;
  totalCriteria: number;
  /** Доля веса карты, участвовавшая в нормализованном балле. */
  evidenceCoverage: number;
};

export type Analysis = {
  transcript: Transcript;
  findings: Finding[];
  scored: Scored;
  /** Конец разговора, если не подтверждён следующий шаг; это сигнал риска, а не факт потери сделки. */
  lossAt: number | null;
  /** Сколько выводов модели отклонила защита. */
  rejected: number;
  model: string;
};
