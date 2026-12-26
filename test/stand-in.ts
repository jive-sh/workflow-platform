const standsFor = <Kind extends EventTarget>(target: EventTarget): target is Kind => target instanceof EventTarget;

/** An object that stands for one of the page's: it has only what the test gives it, and is of the type the code under test asks for. */
export const standIn = <Kind extends EventTarget>(target: EventTarget): Kind => {
  if (!standsFor<Kind>(target)) throw new Error("only an event target can stand for one");
  return target;
};
