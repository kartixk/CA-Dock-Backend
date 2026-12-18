// Public interface of the notifications module.
export { notificationRoutes } from "./routes.js";
export {
  notify,
  pruneNotifications,
  type NewNotification,
  type NotificationDeps,
} from "./service.js";
