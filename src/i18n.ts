import { LOCALES, type Locale } from "./shared.ts";

const en = {
  version: "Version",
  latest: "latest",
  readOnly: "Older version, read-only",
  newVersion: "New version available",
  load: "Load",
  expired: "This page has expired. Copy any unsent text before you reload it.",
  reload: "Reload",
  yourName: "Your name",
  nameHint: "Shown next to your comments",
  save: "Save",
  cancel: "Cancel",
  changeName: "Change name",
  password: "Password",
  open: "Open",
  wrongPassword: "Wrong password",
  tooManyAttempts: "Too many attempts. Try again in a few minutes.",
  notFoundTitle: "Page not found",
  notFoundText: "The link may be incomplete or no longer valid. Ask the person who sent it for a new one.",
};

export type Texts = typeof en;

const TEXTS: Record<Locale, Texts> = {
  en,
  fr: {
    version: "Version",
    latest: "la plus récente",
    readOnly: "Ancienne version, en lecture seule",
    newVersion: "Nouvelle version disponible",
    load: "Charger",
    expired: "Cette page a expiré. Copiez votre texte non envoyé avant de la recharger.",
    reload: "Recharger",
    yourName: "Votre nom",
    nameHint: "Affiché à côté de vos commentaires",
    save: "Enregistrer",
    cancel: "Annuler",
    changeName: "Modifier le nom",
    password: "Mot de passe",
    open: "Ouvrir",
    wrongPassword: "Mot de passe incorrect",
    tooManyAttempts: "Trop de tentatives. Réessayez dans quelques minutes.",
    notFoundTitle: "Page introuvable",
    notFoundText:
      "Le lien est peut-être incomplet ou n’est plus valide. Demandez-en un nouveau à la personne qui vous l’a envoyé.",
  },
  de: {
    version: "Version",
    latest: "aktuell",
    readOnly: "Ältere Version, nur zum Lesen",
    newVersion: "Neue Version verfügbar",
    load: "Laden",
    expired: "Diese Seite ist abgelaufen. Kopiere noch nicht gesendeten Text, bevor du sie neu lädst.",
    reload: "Neu laden",
    yourName: "Dein Name",
    nameHint: "Wird neben deinen Kommentaren angezeigt",
    save: "Speichern",
    cancel: "Abbrechen",
    changeName: "Namen ändern",
    password: "Passwort",
    open: "Öffnen",
    wrongPassword: "Falsches Passwort",
    tooManyAttempts: "Zu viele Versuche. Bitte in einigen Minuten erneut versuchen.",
    notFoundTitle: "Seite nicht gefunden",
    notFoundText:
      "Der Link ist vielleicht unvollständig oder nicht mehr gültig. Bitte die Person, die dir den Link geschickt hat, um einen neuen.",
  },
  es: {
    version: "Versión",
    latest: "la más reciente",
    readOnly: "Versión antigua, solo lectura",
    newVersion: "Nueva versión disponible",
    load: "Cargar",
    expired: "Esta página ha caducado. Copia el texto que no hayas enviado antes de recargarla.",
    reload: "Recargar",
    yourName: "Tu nombre",
    nameHint: "Se muestra junto a tus comentarios",
    save: "Guardar",
    cancel: "Cancelar",
    changeName: "Cambiar nombre",
    password: "Contraseña",
    open: "Abrir",
    wrongPassword: "Contraseña incorrecta",
    tooManyAttempts: "Demasiados intentos. Inténtalo de nuevo en unos minutos.",
    notFoundTitle: "Página no encontrada",
    notFoundText:
      "Puede que el enlace esté incompleto o ya no sea válido. Pide uno nuevo a la persona que te lo envió.",
  },
  it: {
    version: "Versione",
    latest: "la più recente",
    readOnly: "Versione meno recente, sola lettura",
    newVersion: "Nuova versione disponibile",
    load: "Carica",
    expired: "Questa pagina è scaduta. Copia il testo non ancora inviato prima di ricaricarla.",
    reload: "Ricarica",
    yourName: "Il tuo nome",
    nameHint: "Visibile accanto ai tuoi commenti",
    save: "Salva",
    cancel: "Annulla",
    changeName: "Cambia nome",
    password: "Password",
    open: "Apri",
    wrongPassword: "Password errata",
    tooManyAttempts: "Troppi tentativi. Riprova tra qualche minuto.",
    notFoundTitle: "Pagina non trovata",
    notFoundText:
      "Il link potrebbe essere incompleto o non più valido. Chiedine uno nuovo a chi te l’ha inviato.",
  },
  pt: {
    version: "Versão",
    latest: "mais recente",
    readOnly: "Versão antiga, somente leitura",
    newVersion: "Nova versão disponível",
    load: "Carregar",
    expired: "Esta página expirou. Copie o texto ainda não enviado antes de recarregá-la.",
    reload: "Recarregar",
    yourName: "Seu nome",
    nameHint: "Aparece ao lado dos seus comentários",
    save: "Salvar",
    cancel: "Cancelar",
    changeName: "Alterar nome",
    password: "Senha",
    open: "Abrir",
    wrongPassword: "Senha incorreta",
    tooManyAttempts: "Muitas tentativas. Tente novamente em alguns minutos.",
    notFoundTitle: "Página não encontrada",
    notFoundText: "O link pode estar incompleto ou não ser mais válido. Peça um novo a quem o enviou.",
  },
  ru: {
    version: "Версия",
    latest: "последняя",
    readOnly: "Старая версия, только для чтения",
    newVersion: "Доступна новая версия",
    load: "Открыть",
    expired: "Срок действия страницы истёк. Скопируйте неотправленный текст, прежде чем обновить её.",
    reload: "Обновить",
    yourName: "Ваше имя",
    nameHint: "Отображается рядом с вашими комментариями",
    save: "Сохранить",
    cancel: "Отмена",
    changeName: "Изменить имя",
    password: "Пароль",
    open: "Открыть",
    wrongPassword: "Неверный пароль",
    tooManyAttempts: "Слишком много попыток. Повторите через несколько минут.",
    notFoundTitle: "Страница не найдена",
    notFoundText:
      "Возможно, ссылка неполная или больше не действует. Попросите новую у того, кто её прислал.",
  },
  ja: {
    version: "バージョン",
    latest: "最新",
    readOnly: "古いバージョン（閲覧のみ）",
    newVersion: "新しいバージョンがあります",
    load: "読み込む",
    expired: "このページの有効期限が切れました。未送信のテキストをコピーしてから再読み込みしてください。",
    reload: "再読み込み",
    yourName: "お名前",
    nameHint: "コメントの横に表示されます",
    save: "保存",
    cancel: "キャンセル",
    changeName: "名前を変更",
    password: "パスワード",
    open: "開く",
    wrongPassword: "パスワードが違います",
    tooManyAttempts: "試行回数が多すぎます。数分後にもう一度お試しください。",
    notFoundTitle: "ページが見つかりません",
    notFoundText:
      "リンクが不完全か、無効になっている可能性があります。送信者に新しいリンクを依頼してください。",
  },
  ko: {
    version: "버전",
    latest: "최신",
    readOnly: "구버전, 읽기 전용",
    newVersion: "새 버전이 있습니다",
    load: "불러오기",
    expired: "이 페이지가 만료되었습니다. 보내지 않은 텍스트를 복사한 후 새로고침하세요.",
    reload: "새로고침",
    yourName: "이름",
    nameHint: "댓글 옆에 표시됩니다",
    save: "저장",
    cancel: "취소",
    changeName: "이름 변경",
    password: "비밀번호",
    open: "열기",
    wrongPassword: "비밀번호가 올바르지 않습니다",
    tooManyAttempts: "시도 횟수가 너무 많습니다. 몇 분 후에 다시 시도하세요.",
    notFoundTitle: "페이지를 찾을 수 없습니다",
    notFoundText:
      "링크가 불완전하거나 더 이상 유효하지 않을 수 있습니다. 링크를 보낸 사람에게 새 링크를 요청하세요.",
  },
};

export const t = (locale: Locale): Texts => TEXTS[locale];

export function pickLocale(acceptLanguage = ""): Locale {
  const wanted = acceptLanguage
    .split(",")
    .map((entry) => {
      const [tag, ...parameters] = entry.split(";").map((part) => part.trim().toLowerCase());
      const q = parameters.find((parameter) => parameter.startsWith("q="))?.slice(2) ?? "1";
      return { language: tag.split("-")[0], q: Number(q) };
    })
    .filter(({ q }) => q > 0)
    .sort((a, b) => b.q - a.q);
  for (const { language } of wanted) {
    const locale = LOCALES.find((known) => known === language);
    if (locale) return locale;
  }
  return "en";
}
