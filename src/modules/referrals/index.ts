// Public interface of the referrals module (the platform console's side of it).
export { creditQuery, creditSchema, referralQuery } from "./schema.js";
export {
  approveReferral,
  grantCredit,
  listCredits,
  listReferrals,
  rejectReferral,
} from "./service.js";
