/** Персоны клиента для тренажёра: характер, стартовое состояние и чем он трудный для менеджера. */
export type Persona = {
  id: string;
  name: string;
  character: string;
  trust: number;
  patience: number;
  difficulty: string;
  hiddenPain: string;
  /** Ключи ситуаций из phrases.ts, которыми эта персона отговаривается. */
  objections: string[];
  opening: string;
  /** Подходит только для звонка в компанию (секретарь, согласование наверху). */
  b2bOnly?: boolean;
};

const hello = "Алло. Да, слушаю.";

export const PERSONAS: Persona[] = [
  { id: "busy-boss", name: "Занятой директор", character: "торопится, перебивает, ценит каждую минуту", trust: 3, patience: 4, difficulty: "Нужна польза за 15 секунд", hiddenPain: "тратит время на рутину, но признаёт это неохотно", objections: ["postpone", "interest", "refuse"], opening: hello },
  { id: "skeptic", name: "Скептик-собственник", character: "не верит рекламным звонкам, просит доказательств", trust: 2, patience: 6, difficulty: "Требует доказательств", hiddenPain: "предыдущие подрядчики не оправдали ожиданий", objections: ["distrust", "refuse", "guarantee"], opening: hello },
  { id: "secretary", name: "Секретарь-фильтр", character: "вежливо, но твёрдо не пускает к руководителю", trust: 4, patience: 5, difficulty: "Без ЛПР звонок не идёт дальше", hiddenPain: "начальник просил не соединять с рекламой, но ждёт важного звонка", objections: ["filter", "email", "wrongperson"], opening: "Приёмная, слушаю вас.", b2bOnly: true },
  { id: "know-it-all", name: "«Всё сам знаю»", character: "снисходителен, считает, что проблем нет", trust: 3, patience: 6, difficulty: "Не признаёт проблем", hiddenPain: "на самом деле результаты хуже, чем он говорит", objections: ["competitor", "refuse", "distrust"], opening: hello },
  { id: "chatty", name: "Дружелюбный болтун", character: "охотно говорит, но уходит от темы", trust: 6, patience: 8, difficulty: "Теряется цель звонка", hiddenPain: "одиночество и желание выговориться, о деле думает мало", objections: ["postpone", "interest", "price"], opening: "Алло, здравствуйте! Слушаю вас." },
  { id: "aggressive", name: "Агрессивный", character: "сразу груб, раздражён любым звонком", trust: 1, patience: 3, difficulty: "Нужно сохранить спокойствие", hiddenPain: "накопилась усталость, срывается на всех", objections: ["refuse", "filter", "hidden"], opening: "Да. Кто это?" },
  { id: "careful", name: "Осторожный", character: "долго молчит, отвечает односложно", trust: 3, patience: 7, difficulty: "Нужны открытые вопросы", hiddenPain: "боится ошибиться и потерять деньги", objections: ["hidden", "distrust", "postpone"], opening: "Слушаю." },
  { id: "price-hunter", name: "Ценовик", character: "первый вопрос — о цене, остальное не слушает", trust: 3, patience: 5, difficulty: "Не уходить в цену до ценности", hiddenPain: "денег действительно мало, и он боится переплатить", objections: ["price", "competitor", "refuse"], opening: hello },
  { id: "email-me", name: "«Пришлите на почту»", character: "отделывается, лишь бы закончить разговор", trust: 3, patience: 5, difficulty: "Нужно договориться о шаге", hiddenPain: "не хочет решать сейчас, откладывает всё неприятное", objections: ["email", "postpone", "refuse"], opening: hello },
  { id: "has-vendor", name: "Уже работает с другим", character: "доволен текущим исполнителем и не хочет менять", trust: 3, patience: 6, difficulty: "Найти недовольство", hiddenPain: "текущий исполнитель часто подводит, но менять лень", objections: ["competitor", "refuse", "price"], opening: hello },
  { id: "approver", name: "Перестраховщик", character: "всё согласует выше и сам ничего не решает", trust: 4, patience: 6, difficulty: "Выйти на того, кто решает", hiddenPain: "боится ответственности за решение", objections: ["wrongperson", "postpone", "email"], opening: hello, b2bOnly: true },
  { id: "tired", name: "Уставший", character: "на грани выгорания, говорит вяло", trust: 3, patience: 4, difficulty: "Не давить, не грузить", hiddenPain: "не справляется с объёмом дел, но просить помощи не привык", objections: ["postpone", "refuse", "hidden"], opening: "Да… слушаю." },
  { id: "techie", name: "Технарь", character: "вникает в детали, задаёт точные вопросы", trust: 4, patience: 7, difficulty: "Нужна экспертность", hiddenPain: "боится, что решение окажется сырым или неэффективным", objections: ["distrust", "guarantee", "interest"], opening: hello },
  { id: "young", name: "Молодой предприниматель", character: "энергичный, любопытный, всем интересуется", trust: 6, patience: 8, difficulty: "Не расплыться, закрыть шаг", hiddenPain: "хочет расти быстрее, но не знает, с чего начать", objections: ["interest", "price", "postpone"], opening: "Да, привет! Слушаю." },
  { id: "old-school", name: "Старой школы", character: "не доверяет интернету и модным словам", trust: 2, patience: 6, difficulty: "Говорить без модных слов", hiddenPain: "привык решать лично, по телефону и «по-человечески»", objections: ["distrust", "refuse", "email"], opening: "Алло. Слушаю вас." },
  { id: "meeting", name: "Занят прямо сейчас", character: "на совещании, говорит шёпотом и коротко", trust: 4, patience: 2, difficulty: "Договориться о другом времени", hiddenPain: "вопрос ему нужен, но сейчас он физически не может говорить", objections: ["postpone", "refuse", "email"], opening: "Да… я на совещании, коротко." },
  { id: "burned", name: "Тот, кто уже обжёгся", character: "у него был плохой опыт, не верит обещаниям", trust: 2, patience: 6, difficulty: "Работать с недоверием", hiddenPain: "потерял деньги, когда поверил похожему предложению", objections: ["distrust", "guarantee", "refuse"], opening: hello },
  { id: "wrong-person", name: "Ошибся человеком", character: "не отвечает за эту тему и не понимает, зачем ему звонят", trust: 4, patience: 5, difficulty: "Узнать, кто отвечает", hiddenPain: "знает, кто отвечает за вопрос, но не хочет отдавать контакт", objections: ["wrongperson", "filter", "email"], opening: hello },
  { id: "later", name: "Интересуется, но тянет", character: "«давайте потом», пока не прижмут к конкретной дате", trust: 6, patience: 6, difficulty: "Зафиксировать дату", hiddenPain: "тема важна, но он боится принимать решение", objections: ["postpone", "interest", "price"], opening: hello },
  { id: "honesty-test", name: "Тест на честность", character: "спрашивает о гарантиях и ловит на преувеличениях", trust: 4, patience: 6, difficulty: "Не пообещать лишнего", hiddenPain: "хочет честного ответа, а не красивых обещаний", objections: ["guarantee", "distrust", "price"], opening: hello },
];

export function personaById(id: unknown): Persona {
  return PERSONAS.find((p) => p.id === id) ?? PERSONAS[0]!;
}
