// Public interface of the projects module.
export { projectRoutes } from "./routes.js";
export {
  findProject,
  OPEN_STATUS,
  projectInclude,
  toProject,
  visibleProjects,
  type ProjectDeps,
} from "./service.js";
