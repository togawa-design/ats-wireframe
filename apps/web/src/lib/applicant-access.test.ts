import { describe, expect, it } from "vitest";
import { accessibleApplicantWhere } from "./applicant-access";

type Staff = Parameters<typeof accessibleApplicantWhere>[0];

const own = { selection: { assigned_to: "staff-1" } };
const position = (type: "sogo" | "gino") => ({ OR: [{ position_type: type }, { position_type: null }] });

describe("accessibleApplicantWhere", () => {
  const cases: [Staff["role"], Staff["position_type_access"], object[]][] = [
    ["admin", "both", []],
    ["admin", "sogo", [position("sogo")]],
    ["admin", "gino", [position("gino")]],
    ["recruiter", "both", []],
    ["recruiter", "sogo", [position("sogo")]],
    ["recruiter", "gino", [position("gino")]],
    ["viewer", "both", []],
    ["viewer", "sogo", [position("sogo")]],
    ["viewer", "gino", [position("gino")]],
    ["interviewer", "both", [own]],
    ["interviewer", "sogo", [own, position("sogo")]],
    ["interviewer", "gino", [own, position("gino")]],
  ];

  it.each(cases)("%s / %s の条件", (role, access, conditions) => {
    expect(accessibleApplicantWhere({ id: "staff-1", role, position_type_access: access })).toEqual({
      AND: conditions,
    });
  });
});
