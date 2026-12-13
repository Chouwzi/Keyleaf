import { createContext } from 'react';

export const PrivateBlockIds = createContext<ReadonlySet<string>>(new Set());
