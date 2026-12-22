import {createContext} from 'react';

// The existing cockpit authorization recheck also refreshes its read-only facts.
// A context value changes request dependencies without remounting open drawers.
export const CockpitRefreshContext = createContext(0);
