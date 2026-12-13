import { createClient } from "../database/runtimeClient";
import { getPrimaryDatabaseUrl } from "../database/fileDatabase";
import { initializeAdvancedSettings } from "../services/advancedSettingsService";

const db = createClient({ url: getPrimaryDatabaseUrl() });
try { await initializeAdvancedSettings(db); }
finally { db.close(); }
