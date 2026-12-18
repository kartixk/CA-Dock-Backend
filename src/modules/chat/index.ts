// Public interface of the chat module.
export { chatRoutes } from "./routes.js";
export {
  canUseChannel,
  createGroup,
  deleteMessage,
  editMessage,
  markRead,
  roomsFor,
  sendMessage,
  type ChatDeps,
} from "./service.js";
