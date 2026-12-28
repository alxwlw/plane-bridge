import { type Catalog, type Locale } from '@alxwlw/plane-kit/locale';

/** The English catalog: the keys and shapes every locale must have. */
export const en = {
	// An unknown actor, assignee or mentioned person.
	someone: 'someone',
	// Posts and DMs about a work item: the link text, the DM reasons and the channel headlines.
	openInPlane: 'Open in Plane',
	assigned: 'You were assigned',
	mentionedInDescription: 'You were mentioned in the description',
	mentionedInComment: 'You were mentioned in a comment',
	itemCreated: 'Work item created',
	itemClosed: 'Work item closed',
	itemCancelled: 'Work item cancelled',
	botMentioned: 'Bot mentioned',
	// Answers to an agent run (shown in Plane).
	runInThread: '→ Discord: to the work item thread',
	runNoChannel: 'No channel is set up for this project',
	runNoProject: 'Could not send to Discord: project not found in Plane',
	// Neutral on purpose: no channel names, no hint of what the tenant's map holds.
	runHidden: 'Forwarding to Discord is turned off for this project',
	// Watchdog messages to the service channel (no runbook named: the runbook is private).
	planeBack: 'Plane is sending events again',
	planeSilent: (hours: number, workspace: string) =>
		`Plane has been silent for ${hours} h (${workspace}): check the webhook`,
	// Written into Plane: plain words for an unmapped mention, a nameless file, a link text and the unknown author.
	user: 'user',
	message: 'message',
	messageInDiscord: 'message in Discord',
	file: 'file',
	unknownAuthor: 'unknown',
	role: '@role',
	channel: '#channel',
	// Plane HTML: both parts arrive as ready HTML (a link, an author mention or an escaped name).
	fromDiscordHtml: (linkHtml: string, authorHtml: string) =>
		`From Discord: ${linkHtml} · author: ${authorHtml}`,
	// Message commands: refusals and the answers to a form (ephemeral, shown only to the caller).
	notConfigured: 'This server is not set up.',
	alreadyHandled: 'Already handled.',
	brokenRequest: 'Could not read the Discord request.',
	unknownCommand: 'Unknown command.',
	noMessage: 'Could not read the message.',
	noChannel: 'Could not determine the channel.',
	coldCache: 'Plane is unavailable, try again in a minute.',
	noProjects: 'There is no project to create a work item in.',
	creationHidden: 'Creating work items from Discord is turned off for this project.',
	formExpired: 'The form has expired, run the command again.',
	itemMissing: 'Work item not found.',
	internal: 'Internal error, try again in a minute.',
	titleRequired: 'A title is required.',
	noProjectChosen: 'No project selected.',
	projectNotOffered: 'This project is not in the list, run the command again.',
	noPostPermission: 'no permission to post in the channel',
	keyFormat: 'Use a key like LAB-40.',
	internalError: 'internal error',
	projectNotInPlane: 'project not found in Plane',
	// Modals: Discord caps a title and a label at 45 characters.
	appendModalTitle: 'Comment on a work item',
	keyLabel: 'Work item key',
	textLabel: 'Text',
	createModalTitle: 'Plane work item',
	titleLabel: 'Title',
	descriptionLabel: 'Description',
	projectLabel: 'Project',
	// Commands as registered in a guild: Discord caps a name at 32 characters and a description at 100.
	createCommand: 'Create Plane work item',
	appendCommand: 'Add to work item',
	planeCommandDescription: 'Plane work item card',
	planeLinkCommandDescription: 'Link this thread to a Plane work item',
	keyOptionDescription: 'Work item key, e.g. LAB-40',
	// Discord markdown: every `…Md` parameter is built markdown, passed through untouched.
	quoted: (textMd: string) => `“${textMd}”`,
	alreadyExists: (targetMd: string) => `Already exists: ${targetMd}`,
	createdWithProblem: (targetMd: string, reason: string) =>
		`Work item created: ${targetMd} — ${reason}.`,
	// No final period: it is also a `Failure` message that its reader ends with one.
	keyNotFound: (key: string) => `Work item ${key} not found`,
	alreadyAdded: (whereMd: string) => `Already added: ${whereMd}`,
	commentAdded: (whereMd: string) => `→ comment in ${whereMd}`,
	failed: (reason: string) => `Failed: ${reason}.`,
	// A request that got no answer at all.
	planeNotResponding: 'Plane is not responding',
	discordNotResponding: 'Discord is not responding',
	planeAnswered: (status: number) => `Plane answered ${status}`,
	discordAnswered: (status: number) => `Discord answered ${status}`,
	// The message command of a channel that files into Intake.
	inIntake: 'in Intake: the decision will come here',
	// No final period: a `Failure` message.
	intakeRefused: 'Plane did not take the request, check that Intake is on in the project',
	// The decision on a request; `targetMd` and `ofMd` are links to the request and to what it repeats.
	requestAccepted: (targetMd: string) => `Request accepted: ${targetMd}`,
	requestDeclined: (targetMd: string) => `Request declined: ${targetMd}`,
	requestDuplicate: (targetMd: string, ofMd: string | null) =>
		`Request closed as a duplicate: ${targetMd}${ofMd === null ? '' : ` → ${ofMd}`}`,
	// `/plane` and `/plane-link`, and the work item card.
	notThread: 'This command works in a thread.',
	cannotJoinThread: 'Cannot join the thread: add @Plane to the thread and try again.',
	threadLinkedElsewhere: 'This thread is already linked to another work item.',
	threadLinkedTo: (key: string) => `This thread is already linked to ${key}.`,
	// `targetMd` is built Discord markdown; it is not escaped here.
	threadLinked: (targetMd: string) => `Thread linked to ${targetMd}.`,
	stateField: 'State',
	assigneesField: 'Assignees',
	priorityField: 'Priority',
	priorityUrgent: 'Urgent',
	priorityHigh: 'High',
	priorityMedium: 'Medium',
	priorityLow: 'Low',
};

export type Messages = Catalog<typeof en>;

export const ru: Messages = {
	someone: 'кто-то',
	openInPlane: 'Открыть в Plane',
	assigned: 'Тебя назначили',
	mentionedInDescription: 'Тебя упомянули в описании',
	mentionedInComment: 'Тебя упомянули в комментарии',
	itemCreated: 'Задача создана',
	itemClosed: 'Задача закрыта',
	itemCancelled: 'Задача отменена',
	botMentioned: 'Упомянули бота',
	runInThread: '→ Discord: в тред задачи',
	runNoChannel: 'Канал для проекта не настроен',
	runNoProject: 'Не удалось отправить в Discord: проект не найден в Plane',
	runHidden: 'Пересылка в Discord для этого проекта отключена',
	planeBack: 'Plane снова на связи',
	planeSilent: (hours, workspace) =>
		`Plane молчит ${hours} ч (${workspace}): проверь вебхук — runbook plane-discord`,
	user: 'пользователь',
	message: 'сообщение',
	messageInDiscord: 'сообщение в Discord',
	file: 'файл',
	unknownAuthor: 'неизвестный',
	role: '@роль',
	channel: '#канал',
	fromDiscordHtml: (linkHtml, authorHtml) => `Из Discord: ${linkHtml} · автор: ${authorHtml}`,
	notConfigured: 'Этот сервер не настроен.',
	alreadyHandled: 'Уже обработано.',
	brokenRequest: 'Не удалось разобрать запрос Discord.',
	unknownCommand: 'Неизвестная команда.',
	noMessage: 'Не удалось прочитать сообщение.',
	noChannel: 'Не удалось определить канал.',
	coldCache: 'Plane недоступен, повтори через минуту.',
	noProjects: 'Нет проектов, в которые можно создать задачу.',
	creationHidden: 'Для этого проекта создание задач из Discord отключено.',
	formExpired: 'Форма устарела, вызови команду ещё раз.',
	itemMissing: 'Задача не найдена.',
	internal: 'Внутренняя ошибка, повтори через минуту.',
	titleRequired: 'Название обязательно.',
	noProjectChosen: 'Проект не выбран.',
	projectNotOffered: 'Этого проекта нет в списке, вызови команду ещё раз.',
	noPostPermission: 'нет прав писать в канал',
	keyFormat: 'Нужен ключ вида LAB-40.',
	internalError: 'внутренняя ошибка',
	projectNotInPlane: 'проект не найден в Plane',
	appendModalTitle: 'Комментарий в задачу',
	keyLabel: 'Ключ задачи',
	textLabel: 'Текст',
	createModalTitle: 'Задача в Plane',
	titleLabel: 'Название',
	descriptionLabel: 'Описание',
	projectLabel: 'Проект',
	createCommand: 'Создать задачу в Plane',
	appendCommand: 'Добавить в задачу',
	planeCommandDescription: 'Карточка задачи Plane',
	planeLinkCommandDescription: 'Привязать тред к задаче Plane',
	keyOptionDescription: 'Ключ задачи, например LAB-40',
	quoted: (textMd) => `«${textMd}»`,
	alreadyExists: (targetMd) => `Уже есть: ${targetMd}`,
	createdWithProblem: (targetMd, reason) => `Задача создана: ${targetMd} — ${reason}.`,
	keyNotFound: (key) => `Задача ${key} не найдена`,
	alreadyAdded: (whereMd) => `Уже добавлено: ${whereMd}`,
	commentAdded: (whereMd) => `→ комментарий в ${whereMd}`,
	failed: (reason) => `Не получилось: ${reason}.`,
	planeNotResponding: 'Plane не отвечает',
	discordNotResponding: 'Discord не отвечает',
	planeAnswered: (status) => `Plane ответил ${status}`,
	discordAnswered: (status) => `Discord ответил ${status}`,
	inIntake: 'в Intake: решение придёт сюда',
	intakeRefused: 'Plane не принял запрос, проверь, включён ли Intake в проекте',
	requestAccepted: (targetMd) => `Запрос принят: ${targetMd}`,
	requestDeclined: (targetMd) => `Запрос отклонён: ${targetMd}`,
	requestDuplicate: (targetMd, ofMd) =>
		`Запрос закрыт как дубликат: ${targetMd}${ofMd === null ? '' : ` → ${ofMd}`}`,
	notThread: 'Команда работает в треде.',
	cannotJoinThread: 'Не могу войти в тред: добавь @Plane в тред и повтори.',
	threadLinkedElsewhere: 'Тред уже привязан к другой задаче.',
	threadLinkedTo: (key) => `Тред уже привязан к ${key}.`,
	threadLinked: (targetMd) => `Тред привязан к ${targetMd}.`,
	stateField: 'Состояние',
	assigneesField: 'Исполнители',
	priorityField: 'Приоритет',
	priorityUrgent: 'Срочный',
	priorityHigh: 'Высокий',
	priorityMedium: 'Средний',
	priorityLow: 'Низкий',
};

/** One catalog per locale: a new `Locale` without a catalog is a type error here. */
const CATALOGS: Record<Locale, Messages> = { en, ru };

export function messages(locale: Locale): Messages {
	return CATALOGS[locale];
}
