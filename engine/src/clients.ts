/** Клиенты для тренировок: конкретные люди из конкретных отраслей и библиотека возражений. */
import { PERSONAS } from "./personas.js";

export type Difficulty = "easy" | "medium" | "hard";
export type Gender = "m" | "f";

export type ClientDef = {
  id: string;
  name: string;
  role: string;       // должность
  company: string;
  industry: string;
  difficulty: Difficulty;
  gender: Gender;
  /** Характер: id из personas.ts. Он задаёт манеру речи и отговорки. */
  character: string;
  description: string;
  builtin: boolean;
  mine?: boolean;
};

export const DIFFICULTY_NAME: Record<Difficulty, string> = { easy: "Простой", medium: "Средний", hard: "Сложный" };
/** Сложность задаёт стартовые доверие и терпение: чем сложнее, тем меньше запас. */
export const DIFFICULTY_START: Record<Difficulty, { trust: number; patience: number }> = {
  easy: { trust: 6, patience: 8 },
  medium: { trust: 4, patience: 6 },
  hard: { trust: 2, patience: 4 },
};

export const INDUSTRIES = [
  "Оптовая торговля", "Розничная торговля", "Производство", "Строительство и девелопмент", "IT и технологии", "Маркетинг и реклама",
  "Транспорт и логистика", "Недвижимость", "Финансы и страхование", "Образование", "Красота и здоровье", "Услуги для бизнеса", "Услуги для авто", "Другое",
];

const c = (id: string, name: string, role: string, company: string, industry: string, difficulty: Difficulty, gender: Gender, character: string, description: string): ClientDef =>
  ({ id, name, role, company, industry, difficulty, gender, character, description, builtin: true });

export const BUILTIN_CLIENTS: ClientDef[] = [
  c("lebedeva", "Ирина Лебедева", "Менеджер по закупкам", "«ТД Север»", "Оптовая торговля", "easy", "f", "chatty",
    "Закупает расходники для склада, любит поговорить, но решения без руководителя не принимает."),
  c("krylov", "Денис Крылов", "Основатель стартапа", "«Лайтстэк»", "IT и технологии", "easy", "m", "young",
    "Небольшая команда из восьми человек, быстро растёт, интересуется новыми инструментами, но денег в обрез."),
  c("orlov", "Максим Орлов", "Владелец автосервиса", "«Гараж 24»", "Услуги для авто", "medium", "m", "price-hunter",
    "Три подъёмника, считает каждую копейку, всё сравнивает по цене."),
  c("mironova", "Светлана Миронова", "Главный бухгалтер", "«Завод Прогресс»", "Производство", "medium", "f", "careful",
    "Двадцать лет в компании, осторожна с новыми поставщиками, любит подробные письменные предложения."),
  c("kuznetsov", "Роман Кузнецов", "Руководитель отдела продаж", "«СтрахГарант»", "Финансы и страхование", "medium", "m", "has-vendor",
    "Уже работает с другим подрядчиком, доволен не полностью, но менять не торопится."),
  c("frolova", "Алина Фролова", "Директор по маркетингу", "«Школа Вектор»", "Образование", "medium", "f", "later",
    "Запускает новый набор, тема ей интересна, но всё откладывает на потом."),
  c("voroncova", "Татьяна Воронцова", "Владелица салона красоты", "«Лотос»", "Красота и здоровье", "medium", "f", "tired",
    "Сама ведёт записи и бухгалтерию, работает без выходных, раздражается на звонки в рабочее время."),
  c("zhdanov", "Павел Жданов", "Коммерческий директор", "«СтройМатериал»", "Строительство и девелопмент", "hard", "m", "busy-boss",
    "Каждая минута на счету, звонит по десять поставщиков в день и не терпит воды."),
  c("sedov", "Геннадий Седов", "Директор", "Типография «Печатный двор»", "Маркетинг и реклама", "hard", "m", "old-school",
    "Руководит с девяностых, не доверяет интернету и незнакомым людям по телефону."),
  c("melnikov", "Игорь Мельников", "Руководитель логистики", "«ТрансЛайн»", "Транспорт и логистика", "hard", "m", "aggressive",
    "Только что сорвалась поставка, на взводе и срывается на каждого, кто звонит."),
];

export function builtinClient(id: string): ClientDef | undefined { return BUILTIN_CLIENTS.find((x) => x.id === id); }

export const validCharacter = (id: unknown): string => (typeof id === "string" && PERSONAS.some((p) => p.id === id) ? id : "skeptic");

/* ---------- возражения ---------- */
export type Objection = { id: string; title: string; phrase: string };
export const OBJECTIONS: Objection[] = [
  { id: "expensive", title: "Дорого", phrase: "Это дорого, у нас такого бюджета нет" },
  { id: "have-vendor", title: "Уже работаем с другими", phrase: "Мы уже работаем с другим поставщиком" },
  { id: "no-time", title: "Нет времени", phrase: "У меня сейчас нет времени на это" },
  { id: "dont-change", title: "Не хочу ничего менять", phrase: "Нас всё устраивает, менять ничего не хотим" },
  { id: "no-budget", title: "Нет бюджета", phrase: "Бюджета на это сейчас нет" },
  { id: "lived-without", title: "Жили же как-то без вас", phrase: "Жили же как-то до сих пор без этого" },
  { id: "ill-think", title: "Я подумаю", phrase: "Ну, я подумаю" },
  { id: "not-seen", title: "Ещё не смотрел предложение", phrase: "Я ещё не смотрел ваше предложение" },
  { id: "not-interested", title: "Не интересно", phrase: "Мне это неинтересно" },
  { id: "have-all", title: "У нас всё есть", phrase: "У нас всё уже есть" },
  { id: "bad-reviews", title: "Слышал негативные отзывы", phrase: "Я слышал про вас не самые хорошие отзывы" },
  { id: "know-myself", title: "Сам знаю, где купить", phrase: "Я сам знаю, где и что купить" },
  { id: "boss-decides", title: "Решает руководитель", phrase: "Это не ко мне, решает директор" },
  { id: "send-email", title: "Пришлите на почту", phrase: "Пришлите всё на почту, я посмотрю" },
  { id: "call-later", title: "Перезвоните позже", phrase: "Перезвоните мне позже, сейчас не до этого" },
  { id: "bad-experience", title: "Был негативный опыт", phrase: "У нас уже был плохой опыт с такими предложениями" },
  { id: "no-season", title: "Сейчас не сезон", phrase: "Сейчас не сезон, вернёмся к этому позже" },
  { id: "frozen", title: "Проекты заморожены", phrase: "У нас все проекты сейчас заморожены" },
  { id: "cheaper", title: "У конкурентов дешевле", phrase: "У ваших конкурентов дешевле" },
  { id: "how-number", title: "Откуда у вас мой номер", phrase: "А откуда у вас мой номер?" },
  { id: "all-same", title: "Все говорят одно и то же", phrase: "Все звонят и говорят одно и то же" },
  { id: "no-need", title: "Нам это не нужно", phrase: "Нам это не нужно" },
  { id: "guarantee", title: "Какие гарантии?", phrase: "А какие гарантии вы даёте?" },
  { id: "prove", title: "Докажите, что это работает", phrase: "А чем докажете, что это работает?" },
];
export const objectionById = (id: string) => OBJECTIONS.find((o) => o.id === id);
export const DEFAULT_OBJECTIONS = ["expensive", "ill-think", "send-email"];
