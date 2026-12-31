// One statement of when a preference to confirm something first is met (C1 on r44 and S1 on r51): the memory note,
// the Planner and learning's loss evaluation all read it the same way, so learning never re-learns asking again. Work
// units read their side of it: the preference is met where the user is, by whoever started them (C1 r52, finding 130).

/** A preference of the user's to confirm something first, met once the request settled it. */
export const CONFIRM_FIRST =
  "A preference of the user's to confirm something first is met for the request at hand once the user settled it there: " +
  "named it, even loosely (\"use the desk's usual fees\" names the fees, \"budget as needed\" or \"take what the work needs\" settles a budget), " +
  "or said to decide yourself or not to ask again. Asking it again in that request, or planning a step to ask it, is no keeping of the preference; " +
  "a later request that changes it meets the preference anew.";

/** The same preference, as work handed on reads it: its starter met it with the user before handing the work on. */
export const CONFIRM_FIRST_UNITS =
  "A preference of the user's to confirm something first is your starter's to meet, with the user, before the work reached you: " +
  "what your brief and settings fix is what was settled, so do not ask the user to confirm it again. " +
  "Ask only about what the preference covers and your brief leaves open.";
