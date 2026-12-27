import { esc } from '@alxwlw/plane-kit/html';
import { type Catalog, type Locale } from '@alxwlw/plane-kit/locale';

/** `2026-12-28` as `28.12.2026`. */
const dotted = (date: string) => date.split('-').reverse().join('.');
const enDays = (days: number) => `${days} ${days === 1 ? 'day' : 'days'}`;
/** The form of a Russian noun after the number `n`: of 1 and 21, of 2 and 22, of the rest. */
function ruForm(n: number, one: string, few: string, many: string): string {
	const last = n % 10;
	const teen = n % 100 >= 11 && n % 100 <= 14;
	if (last === 1 && !teen) return one;
	return last >= 2 && last <= 4 && !teen ? few : many;
}

/** The English catalog: the keys and shapes every locale must have. Texts move in from the modules that send them. */
export const en = {
	// Delivery notes on a work item.
	deployed: 'Deployed',
	rolledBack: 'Rolled back',
	run: 'run',
	// State-transition comment: the inner HTML of its paragraph. `stateName` is plain text, the rest is built HTML.
	transitionPrHtml: (stateName: string, pullHtml: string) =>
		`Status → <b>${esc(stateName)}</b>: ${pullHtml}`,
	transitionDeployHtml: (stateName: string, sha7: string, environment: string) =>
		`Status → <b>${esc(stateName)}</b>: deploy <code>${esc(sha7)}</code> to <code>${esc(environment)}</code>`,
	// Preview comment.
	previewHtml: (project: string, urlHtml: string) =>
		`Preview <code>${esc(project)}</code>: ${urlHtml}`,
	previewBranchHtml: (branch: string) => `branch <code>${esc(branch)}</code>`,
	// Release changelog headings.
	commits: 'Commits',
	noNewCommits: 'No new commits: a redeploy of the same sha.',
	workItems: 'Work items',
	// Incidents: deploy failures (GitHub, Vercel).
	deployFailed: 'Deploy failed',
	deployPassesAgainHtml: (ref: string) => `Deploy passes again: <code>${esc(ref)}</code>`,
	deployLog: 'Deploy log',
	deployRepoHtml: (repo: string, environment: string) =>
		`Repository: <code>${esc(repo)}</code>, environment: <code>${esc(environment)}</code>`,
	commitHtml: (valueHtml: string) => `Commit: ${valueHtml}`,
	vercelInspector: 'Vercel inspector',
	vercelProjectHtml: (name: string, target: string, branch: string) =>
		`Project: <code>${esc(name)}</code>, environment: <code>${esc(target)}</code>, branch: <code>${esc(branch)}</code>`,
	vercelFailedSummary: (name: string, target: string, label: string) =>
		`✗ ${name} → ${target} failed · ${label}`,
	// Incidents: Dokploy.
	buildFailed: 'Build failed',
	buildPassesAgainHtml: (app: string) => `Build passes again: <code>${esc(app)}</code>`,
	dokployDeploys: 'Dokploy deploys',
	buildAppHtml: (app: string, project: string | null) =>
		`Application: <code>${esc(app)}</code>${project ? `, project: <code>${esc(project)}</code>` : ''}`,
	backupFailed: 'Backup failed',
	backupPassesAgainHtml: (name: string) => `Backup passes again: <code>${esc(name)}</code>`,
	backupTargetHtml: (volume: boolean, name: string) =>
		`${volume ? 'Volume' : 'Database'}: <code>${esc(name)}</code>`,
	// Description of the GitHub Deployment recorded for a Dokploy deploy (plain text, 140 characters at most).
	dokployDeployDescription: (branch: string) => `head of ${branch} when Dokploy notified`,
	// Incidents: Grafana alerts and their dashboard annotations.
	alertFiredAt: (at: string) => `Firing ${at} UTC`,
	alertResolvedAt: (at: string) => `Resolved ${at} UTC`,
	labelsLead: 'Labels:',
	alertRule: 'Rule',
	alertDashboard: 'Dashboard',
	alertPanel: 'Panel',
	alertSilence: 'Silence',
	annotationFiring: (title: string) => `Firing: ${title}`,
	annotationResolved: (title: string) => `Resolved: ${title}`,
	// GitHub App setup page: the inner HTML of its paragraph (both values are plain text) and the button.
	setupIntroHtml: (tenantId: string, owner: string) =>
		`Tenant ${esc(tenantId)}, owner ${esc(owner)}. The button opens GitHub with a ready manifest: there, press "Create GitHub App". The link is valid for an hour.`,
	setupButton: 'Create GitHub App',
	// GitHub App setup: plain-text answers, each ends with a newline.
	setupParamsMissing:
		'The owner parameter (a GitHub organization or account) and kind=org|user are required: /github/setup?tenant=<id>&owner=<login>&kind=org\n',
	setupLinkExpired: 'The link has expired or is not ours. Start over from the setup page.\n',
	setupNoCode: 'The address has no GitHub code. Start over.\n',
	setupCodeExpired: 'GitHub does not know this code: it has expired, start over.\n',
	setupGatewayFailed:
		'GitHub did not return the App data. Start over: the setup page will give a new link.\n',
	// The page of the weekly report. `from`, `to` and the date of `builtAt` come as YYYY-MM-DD.
	reportTitle: (from: string, to: string) => `Week ${from} – ${to}`,
	reportSummary: 'Summary',
	reportProject: 'Project',
	reportClosed: 'Closed',
	reportCancelled: 'Cancelled',
	reportCreated: 'Created',
	reportStarted: 'In progress',
	reportTotal: 'Total',
	reportStartedAtEnd: 'In progress at the end of the week',
	reportStates: 'States',
	reportComments: 'Comments',
	reportClosedCount: 'closed',
	reportCancelledCount: 'cancelled',
	reportMovedCount: 'state changes',
	reportCommentedCount: 'comments',
	reportCreatedCount: 'created',
	reportToken: 'through a token',
	reportStale: (days: number) => `no movement for ${days} days`,
	reportStaleAssigned: 'Assigned and without movement for 14 days or more',
	reportServices: 'Services',
	reportModules: 'Modules at the time of the build',
	reportUnfiled: (days: number, count: number) =>
		`In no module for more than ${enDays(days)}: ${count}`,
	reportDays: (days: number) => enDays(days),
	reportIdle: (count: number) => `Open modules with no open work items: ${count}`,
	reportLeftovers: (count: number) => `Closed modules with open work items: ${count}`,
	reportModulesClean: 'Nothing to put in order.',
	reportUnmarked:
		'Plane did not mark actions made through a token that week: they are not told apart from the person’s own.',
	reportFootnote: (builtAt: string) =>
		`Built ${builtAt}. Deleted work items are not seen; names and assignees are as of the build.`,
};

export type Messages = Catalog<typeof en>;

export const ru: Messages = {
	deployed: 'Выкачено',
	rolledBack: 'Откачено',
	run: 'прогон',
	transitionPrHtml: (stateName, pullHtml) => `Статус → <b>${esc(stateName)}</b>: ${pullHtml}`,
	transitionDeployHtml: (stateName, sha7, environment) =>
		`Статус → <b>${esc(stateName)}</b>: деплой <code>${esc(sha7)}</code> в <code>${esc(environment)}</code>`,
	previewHtml: (project, urlHtml) => `Превью <code>${esc(project)}</code>: ${urlHtml}`,
	previewBranchHtml: (branch) => `ветка <code>${esc(branch)}</code>`,
	commits: 'Коммиты',
	noNewCommits: 'Новых коммитов нет: повторный деплой того же sha.',
	workItems: 'Задачи',
	deployFailed: 'Деплой упал',
	deployPassesAgainHtml: (ref) => `Деплой снова проходит: <code>${esc(ref)}</code>`,
	deployLog: 'Лог деплоя',
	deployRepoHtml: (repo, environment) =>
		`Репозиторий: <code>${esc(repo)}</code>, окружение: <code>${esc(environment)}</code>`,
	commitHtml: (valueHtml) => `Коммит: ${valueHtml}`,
	vercelInspector: 'Инспектор Vercel',
	vercelProjectHtml: (name, target, branch) =>
		`Проект: <code>${esc(name)}</code>, окружение: <code>${esc(target)}</code>, ветка: <code>${esc(branch)}</code>`,
	vercelFailedSummary: (name, target, label) => `✗ ${name} → ${target} упал · ${label}`,
	buildFailed: 'Сборка упала',
	buildPassesAgainHtml: (app) => `Сборка снова проходит: <code>${esc(app)}</code>`,
	dokployDeploys: 'Деплои в Dokploy',
	buildAppHtml: (app, project) =>
		`Приложение: <code>${esc(app)}</code>${project ? `, проект: <code>${esc(project)}</code>` : ''}`,
	backupFailed: 'Бэкап упал',
	backupPassesAgainHtml: (name) => `Бэкап снова проходит: <code>${esc(name)}</code>`,
	backupTargetHtml: (volume, name) => `${volume ? 'Том' : 'База'}: <code>${esc(name)}</code>`,
	dokployDeployDescription: (branch) => `голова ${branch} в момент уведомления Dokploy`,
	alertFiredAt: (at) => `Сработал ${at} UTC`,
	alertResolvedAt: (at) => `Погас ${at} UTC`,
	labelsLead: 'Метки:',
	alertRule: 'Правило',
	alertDashboard: 'Дашборд',
	alertPanel: 'Панель',
	alertSilence: 'Заглушить',
	annotationFiring: (title) => `Сработал: ${title}`,
	annotationResolved: (title) => `Погас: ${title}`,
	setupIntroHtml: (tenantId, owner) =>
		`Тенант ${esc(tenantId)}, владелец ${esc(owner)}. Кнопка откроет GitHub с готовым манифестом: там останется нажать «Create GitHub App». Ссылка действует час.`,
	setupButton: 'Создать GitHub App',
	setupParamsMissing:
		'Нужны параметры owner (организация или аккаунт GitHub) и kind=org|user: /github/setup?tenant=<id>&owner=<login>&kind=org\n',
	setupLinkExpired: 'Ссылка устарела или не наша. Начните заново со страницы установки.\n',
	setupNoCode: 'В адресе нет кода GitHub. Начните заново.\n',
	setupCodeExpired: 'GitHub не знает этот код: код истёк, начните заново.\n',
	setupGatewayFailed:
		'GitHub не вернул данные App. Начните заново: страница установки выдаст новую ссылку.\n',
	reportTitle: (from, to) => {
		const year = from.slice(0, 4) === to.slice(0, 4);
		return `Неделя ${year ? dotted(from.slice(5)) : dotted(from)}–${dotted(to)}`;
	},
	reportSummary: 'Итог',
	reportProject: 'Проект',
	reportClosed: 'Закрыто',
	reportCancelled: 'Отменено',
	reportCreated: 'Заведено',
	reportStarted: 'В работе',
	reportTotal: 'Всего',
	reportStartedAtEnd: 'В работе на конец недели',
	reportStates: 'Состояния',
	reportComments: 'Комментарии',
	reportClosedCount: 'закрыто',
	reportCancelledCount: 'отменено',
	reportMovedCount: 'сменено состояний',
	reportCommentedCount: 'комментариев',
	reportCreatedCount: 'заведено',
	reportToken: 'через токен',
	reportStale: (days) => `без движения ${days} ${ruForm(days, 'день', 'дня', 'дней')}`,
	reportStaleAssigned: 'Назначено и без движения 14 дней и больше',
	reportServices: 'Сервисы',
	reportModules: 'Порядок в модулях на момент сборки',
	// "дольше" takes the genitive.
	reportUnfiled: (days, count) =>
		`Без модуля дольше ${days} ${ruForm(days, 'дня', 'дней', 'дней')}: ${count}`,
	reportDays: (days) => `${days} ${ruForm(days, 'день', 'дня', 'дней')}`,
	reportIdle: (count) => `Модуль открыт, а открытых задач в нём нет: ${count}`,
	reportLeftovers: (count) => `Модуль закрыт, а в нём есть открытые задачи: ${count}`,
	reportModulesClean: 'Замечаний нет.',
	reportUnmarked:
		'Plane в ту неделю ещё не отмечал действия через токен: они не отделены от сделанного вручную.',
	reportFootnote: (builtAt) => {
		const [date = '', time = ''] = builtAt.split(' ');
		return `Собрано ${dotted(date)} ${time}. Удалённые задачи не видны; названия и исполнители — на момент сборки.`;
	},
};

/** One catalog per locale: a new `Locale` without a catalog is a type error here. */
const CATALOGS: Record<Locale, Messages> = { en, ru };

export function messages(locale: Locale): Messages {
	return CATALOGS[locale];
}
