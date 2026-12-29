import { createClient } from "@libsql/client";
import { enqueueDispatch } from "../../../src/services/decisionDispatch";

const [, , url, input, at] = process.argv;
const db = createClient({url});
try {
	await enqueueDispatch(db, JSON.parse(input), Number(at));
} catch (error) {
	if ((error as {code?:string}).code !== "SQLITE_BUSY") throw error;
} finally {
	db.close();
}
