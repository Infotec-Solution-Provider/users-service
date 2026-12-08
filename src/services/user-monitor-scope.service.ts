import type { SessionData } from "./auth.service";
import directoryCapabilities from "./user-directory-capabilities";
import instances from "./instances.service";

export class UserMonitorError extends Error {
	constructor(readonly status: 400 | 401 | 403 | 409 | 503, message: string) {
		super(message);
	}
}

export interface MonitoredUser {
	id: number;
	name: string;
	sectorId: number | null;
	sectorName: string | null;
}

export interface UserMonitorScope {
	scope: "tenant" | "sector";
	sectorId: number | null;
	users: MonitoredUser[];
}

interface DirectoryRow {
	actorSector: number | string | null;
	id: number | string | null;
	name: string | null;
	sectorId: number | string | null;
	sectorName: string | null;
}

export function assertMonitorIdentity(session: SessionData): void {
	if (session.impersonatorId !== undefined || !Number.isSafeInteger(session.userId) || session.userId < 1) {
		throw new UserMonitorError(403, "Sessão sem acesso à Monitoria de Usuários.");
	}
}

function positiveId(value: number | string | null): number | null {
	const number = Number(value);
	return Number.isSafeInteger(number) && number > 0 ? number : null;
}

export async function resolveUserMonitorScope(
	session: SessionData,
	query: typeof instances.executeQuery = instances.executeQuery.bind(instances),
	requiresVisibilityFilter = directoryCapabilities.requiresVisibilityFilter.bind(directoryCapabilities),
): Promise<UserMonitorScope> {
	assertMonitorIdentity(session);
	if (session.role !== "ADMIN") {
		throw new UserMonitorError(403, "A Monitoria de Usuários requer acesso de administrador.");
	}

	const restrictedTenant = session.instance === "nunes";
	const visibility = await requiresVisibilityFilter(session.instance) ? "AND o.DESATIVAR_EXIBICAO_WHATS = 0" : "";
	const rows = await query<DirectoryRow[]>(
		session.instance,
		`SELECT actor.SETOR AS actorSector, o.CODIGO AS id, o.NOME AS name,
		        o.SETOR AS sectorId, s.NOME AS sectorName
		   FROM operadores actor
		   LEFT JOIN operadores o ON o.ATIVO = 'SIM' AND o.CODIGO > 0
		     AND (o.NIVEL IS NULL OR o.NIVEL <> 'EXTERNO')
		     ${visibility}
		     ${restrictedTenant ? "AND (actor.SETOR = 3 OR (actor.SETOR > 0 AND o.SETOR = actor.SETOR))" : ""}
		   LEFT JOIN w_setores s ON s.CODIGO = o.SETOR
		   WHERE actor.CODIGO = ? AND actor.ATIVO = 'SIM' AND actor.NIVEL = 'ADMIN'
		   ORDER BY o.NOME, o.CODIGO`,
		[session.userId],
	);
	const actor = rows[0];
	if (!actor) throw new UserMonitorError(403, "O acesso à Monitoria de Usuários não está mais disponível.");
	const currentSector = positiveId(actor.actorSector);
	if (restrictedTenant && currentSector === null) {
		throw new UserMonitorError(403, "Setor indisponível para a Monitoria de Usuários.");
	}
	const sectorId = restrictedTenant && currentSector !== 3 ? currentSector : null;

	const users = rows.flatMap((row) => {
		const id = positiveId(row.id);
		if (id === null) return [];
		return [{
			id,
			name: row.name?.trim() || `Operador #${id}`,
			sectorId: positiveId(row.sectorId),
			sectorName: row.sectorName?.trim() || null,
		}];
	});
	return { scope: sectorId === null ? "tenant" : "sector", sectorId, users };
}
