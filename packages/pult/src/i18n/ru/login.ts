import type { LoginMessages } from "../types.js";

export const ruLogin: LoginMessages = {
  title: "Вход",
  checking: "Проверяем вход",
  signIn: "Войти через Taskless",
  switchAccount: "Сменить аккаунт",
  tryAgain: "Попробовать снова",
  in: {
    title: "Пульт",
    description: "",
    action: "Войти через Taskless",
  },
  wrong: {
    title: "Нет доступа",
    description: "Пульт открывает только владелец",
    action: "Сменить аккаунт",
  },
  invite: {
    title: "Нужно приглашение",
    description: "Попросите ссылку у того, кто вас позвал",
    action: "Сменить аккаунт",
  },
  old: {
    title: "Ссылка не действует",
    description: "Её уже открыли или прошло 7 дней",
    action: "Войти через Taskless",
    note: "Если вы уже пользуетесь Пультом, просто войдите.",
  },
  off: {
    title: "Taskless не отвечает",
    description: "Войти пока нельзя",
    action: "Попробовать снова",
  },
  inviteBy: (name) => `${name} зовёт в Пульт`,
  inviteAnonymous: "Вас зовут в Пульт",
  inviteDescription: "Серверы, домены и оплаты в одном месте",
  inviteAction: "Войти через Taskless",
  inviteNote: "Если аккаунта нет, заведёте его там же.",
  reloginTitle: "Сессия закончилась",
  reloginText: "Введённое осталось в форме. Войдите в новой вкладке и вернитесь сюда.",
  reloginAction: "Войти через Taskless",
};
