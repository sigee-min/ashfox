import { showcaseEntryNames } from '../support/showcasecache';
import { assertShowcaseSurfaceTable } from '../support/surfacetable';
for (const id of showcaseEntryNames('worlds')) assertShowcaseSurfaceTable(id);
