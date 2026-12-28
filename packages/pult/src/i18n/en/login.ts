import type { LoginMessages } from "../types.js";

export const enLogin: LoginMessages = {
  title: "Sign in",
  checking: "Checking sign-in",
  signIn: "Sign in with Taskless",
  switchAccount: "Switch account",
  tryAgain: "Try again",
  in: {
    title: "Pult",
    description: "",
    action: "Sign in with Taskless",
  },
  wrong: {
    title: "No access",
    description: "Only the owner can open Pult",
    action: "Switch account",
  },
  invite: {
    title: "Invitation required",
    description: "Ask the person who invited you for a link",
    action: "Switch account",
  },
  old: {
    title: "This link no longer works",
    description: "It has already been opened or 7 days have passed",
    action: "Sign in with Taskless",
    note: "If you already use Pult, just sign in.",
  },
  off: {
    title: "Taskless is not responding",
    description: "Sign-in is unavailable for now",
    action: "Try again",
  },
  inviteBy: (name) => `${name} invites you to Pult`,
  inviteAnonymous: "You're invited to Pult",
  inviteDescription: "Servers, domains, and payments in one place",
  inviteAction: "Sign in with Taskless",
  inviteNote: "If you don't have an account, you'll create one there.",
  reloginTitle: "Session expired",
  reloginText: "Your input is still in the form. Sign in in a new tab and come back here.",
  reloginAction: "Sign in with Taskless",
};
