/** Passed to every service. There is no global current user (ARCH section 5). */
export type Ctx = {
  firmId: string;
  userId: string;
  role: "ADMIN" | "MANAGER" | "STAFF";
  requestId: string;
};
