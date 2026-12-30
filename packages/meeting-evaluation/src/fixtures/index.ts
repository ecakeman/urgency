import { validateFixtureSet } from '../model.js';
import { fixtureExpectations } from './expected.js';
import { fixtureInputs } from './inputs.js';

export { fixtureExpectations } from './expected.js';
export { fixtureInputs } from './inputs.js';

export const evaluationScenarios = validateFixtureSet(fixtureInputs, fixtureExpectations);
