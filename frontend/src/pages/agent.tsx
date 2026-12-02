import { useEffect, useId, useState, type ReactNode } from "react";
import { isAxiosError } from "axios";
import { Brain, Eye, Loader2, ShieldAlert, Zap } from "lucide-react";
import api from "@/api/client";
import { Badge } from "@/components/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/card";
import { ChartCard } from "@/components/chart-card";
import type { ChartInfo } from "@/components/info-popover";
import { KpiCard } from "@/components/kpi-card";
import { GRID, PageState } from "@/components/page-state";
import { useApi } from "@/hooks/use-api";
import { useFilters } from "@/hooks/use-filters";
import type { AgentPrediction, AgentResponse, Diagnostico, Prioridade } from "@/types/api";
import { cn } from "@/utils/cn";
import { formatNumber, formatPercent } from "@/utils/format";

/*
 * Página do agente de IA (Etapa 3 do notebook do Projeto Integrador):
 * a Regressão Logística estima o risco, a Rede Bayesiana combina esse risco
 * com idade e diagnóstico e devolve P(óbito) calibrada, e uma regra converte
 * em prioridade de monitoramento. O backend fica em web_app/dashboard/agente/.
 */

const DIAGNOSTICOS: Diagnostico[] = ["Coma diabético", "Cetoacidose", "Outro diagnóstico"];
const RECORTE = "base completa (o agente é um modelo treinado e não usa os filtros)";

const PRIORIDADE_STYLE: Record<Prioridade, { badge: "coral" | "amber" | "brand"; text: string; bg: string; bar: string }> = {
  Alta: { badge: "coral", text: "text-coral", bg: "bg-coral-soft", bar: "bg-coral" },
  Média: { badge: "amber", text: "text-[#b5760b]", bg: "bg-amber-soft", bar: "bg-amber" },
  Baixa: { badge: "brand", text: "text-brand-strong", bg: "bg-brand-soft", bar: "bg-brand" },
};

/** Exemplos do roteiro de demonstração (Marco 3, seção 1.2). */
const EXEMPLOS: Array<{ idade: string; diagnostico: Diagnostico | null; label: string }> = [
  { idade: "25", diagnostico: "Cetoacidose", label: "25 anos · cetoacidose" },
  { idade: "72", diagnostico: "Cetoacidose", label: "72 anos · cetoacidose" },
  { idade: "80", diagnostico: "Coma diabético", label: "80 anos · coma" },
  { idade: "80", diagnostico: null, label: "80 anos · sem diagnóstico" },
];

const dec = (n: number | null | undefined, digits: number) =>
  formatNumber(n, { minimumFractionDigits: digits, maximumFractionDigits: digits });

/* ----------------------------------------------------------------------- */
/* Simulação de um paciente                                                 */

interface PredictionState {
  data: AgentPrediction | null;
  error: string | null;
  loading: boolean;
}

/** Chama /agent/predict/ a cada mudança do formulário (com um pequeno atraso para digitação). */
function usePrediction(idade: string, diagnostico: Diagnostico | null, usarModelo: boolean): PredictionState {
  const [state, setState] = useState<PredictionState>({ data: null, error: null, loading: true });

  useEffect(() => {
    const controller = new AbortController();
    setState((prev) => ({ ...prev, loading: true }));
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams();
      if (idade.trim()) params.set("idade", idade.trim());
      if (diagnostico) params.set("diagnostico", diagnostico);
      if (!usarModelo) params.set("modelo", "0");
      api
        .get<AgentPrediction>(`/agent/predict/?${params}`, { signal: controller.signal })
        .then((res) => setState({ data: res.data, error: null, loading: false }))
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          const msg = isAxiosError(err) ? (err.response?.data as { erro?: string })?.erro ?? err.message : String(err);
          setState({ data: null, error: msg, loading: false });
        });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [idade, diagnostico, usarModelo]);

  return state;
}

function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: Array<{ value: T; label: string }>;
  value: T;
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1.5">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={cn(
            "rounded-lg border px-3 py-2 text-xs font-bold transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
            value === o.value
              ? "border-brand bg-brand-soft text-brand-strong"
              : "border-line bg-surface text-muted hover:bg-subtle hover:text-ink",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Faixa Baixa / Média / Alta com a posição de P(óbito). */
function DecisionGauge({ p, media, alta }: { p: number; media: number; alta: number }) {
  const max = Math.max(alta * 2.5, p * 1.15);
  const pos = (v: number) => `${Math.min(100, (v / max) * 100)}%`;
  return (
    <div className="mt-3">
      <div className="relative h-2.5 overflow-hidden rounded-full">
        <div className="absolute inset-y-0 left-0 bg-brand/70" style={{ width: pos(media) }} />
        <div className="absolute inset-y-0 bg-amber/80" style={{ left: pos(media), width: `calc(${pos(alta)} - ${pos(media)})` }} />
        <div className="absolute inset-y-0 right-0 bg-coral/80" style={{ left: pos(alta) }} />
      </div>
      <div className="relative h-4">
        <span
          className="absolute -top-4.5 size-4 -translate-x-1/2 rounded-full border-[3px] border-white bg-ink shadow-pop"
          style={{ left: pos(p) }}
          aria-hidden
        />
      </div>
      <div className="relative -mt-1 h-4 text-[10px] text-faint tabular-nums">
        <span className="absolute left-0">0%</span>
        <span className="absolute -translate-x-1/2" style={{ left: pos(media) }}>
          {formatPercent(media)}
        </span>
        <span className="absolute -translate-x-1/2" style={{ left: pos(alta) }}>
          {formatPercent(alta)}
        </span>
      </div>
    </div>
  );
}

function Step({ icon, n, title, children }: { icon: ReactNode; n: number; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="grid size-8 shrink-0 place-items-center rounded-[10px] bg-brand-soft text-brand-strong [&_svg]:size-4">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="text-[10px] font-extrabold tracking-[0.6px] text-faint uppercase">
          {n}. {title}
        </div>
        <div className="mt-1 text-[13px] leading-relaxed text-[#475467]">{children}</div>
      </div>
    </li>
  );
}

function Result({ data }: { data: AgentPrediction }) {
  const style = PRIORIDADE_STYLE[data.prioridade];
  const ev = data.evidencias;
  return (
    <>
      <div className={cn("rounded-[14px] p-4", style.bg)}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-[10px] font-extrabold tracking-[0.6px] text-faint uppercase">Prioridade recomendada</div>
            <div className={cn("text-[26px] leading-tight font-extrabold tracking-[-0.5px]", style.text)}>{data.prioridade}</div>
          </div>
          <div className="text-right">
            <div className="text-[10px] font-extrabold tracking-[0.6px] text-faint uppercase">P(óbito | evidências)</div>
            <div className="text-[26px] leading-tight font-extrabold tracking-[-0.5px] text-ink tabular-nums">
              {formatPercent(data.p_obito)}
            </div>
            <div className="text-[11px] text-muted">
              {dec(data.risco_vs_media, 1)}× a média de {formatPercent(data.taxa_media)}
            </div>
          </div>
        </div>
        <p className="mt-3 text-[13px] leading-relaxed text-ink">{data.recomendacao}</p>
      </div>

      <ol className="mt-5 space-y-4">
        <Step icon={<Eye />} n={1} title="Perceber — evidências da admissão">
          <div className="flex flex-wrap gap-1.5">
            <Badge variant={ev.FaixaIdade ? "brand" : "neutral"}>Faixa de idade: {ev.FaixaIdade ?? "não informada"}</Badge>
            <Badge variant={ev.Diagnostico ? "brand" : "neutral"}>Diagnóstico: {ev.Diagnostico ?? "não definido"}</Badge>
            <Badge variant={ev.RiscoModelo ? "blue" : "neutral"}>
              Risco do modelo:{" "}
              {data.prob_modelo !== null ? `${dec(data.prob_modelo, 2)} → ${ev.RiscoModelo}` : "não usado"}
            </Badge>
          </div>
          {data.prob_modelo !== null && (
            <p className="mt-1.5 text-[11px] text-muted">
              A saída da Regressão Logística é balanceada (class_weight) e não é a chance real: ela entra na rede como um nível de risco.
            </p>
          )}
        </Step>
        <Step icon={<Brain />} n={2} title="Raciocinar — inferência na Rede Bayesiana">
          A rede soma a distribuição conjunta sobre o que não foi observado e devolve{" "}
          <strong className="text-ink">P(óbito) = {formatPercent(data.p_obito, 2)}</strong>, uma probabilidade calibrada com a taxa real
          do treino.
          {data.p_diagnostico_dada_idade && (
            <div className="mt-2 rounded-lg border border-line bg-subtle p-2.5 text-[11px]">
              Sem diagnóstico, a rede usa P(diagnóstico | idade):
              <div className="mt-1.5 space-y-1">
                {DIAGNOSTICOS.map((dg) => (
                  <div key={dg} className="flex items-center gap-2">
                    <span className="w-28 shrink-0">{dg}</span>
                    <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-line">
                      <span
                        className="block h-full rounded-full bg-blue"
                        style={{ width: `${(data.p_diagnostico_dada_idade?.[dg] ?? 0) * 100}%` }}
                      />
                    </span>
                    <span className="w-11 text-right tabular-nums">{formatPercent(data.p_diagnostico_dada_idade?.[dg])}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </Step>
        <Step icon={<Zap />} n={3} title="Agir — regra de decisão">
          Baixa abaixo da taxa média, Média até o dobro, Alta a partir do dobro.
          <DecisionGauge p={data.p_obito} media={data.limiares.media} alta={data.limiares.alta} />
        </Step>
      </ol>
    </>
  );
}

/* ----------------------------------------------------------------------- */
/* Desenho da Rede Bayesiana                                               */

const NODES = {
  FaixaIdade: { x: 85, y: 48, label: "Faixa de idade" },
  Diagnostico: { x: 335, y: 48, label: "Diagnóstico" },
  RiscoModelo: { x: 210, y: 138, label: "Risco do modelo" },
  Obito: { x: 210, y: 236, label: "Óbito (consulta)" },
} as const;
type NodeName = keyof typeof NODES;
const W = 124;
const H = 46;

function edgePath(from: NodeName, to: NodeName) {
  const a = NODES[from];
  const b = NODES[to];
  if (from === "FaixaIdade" && to === "Diagnostico") return `M ${a.x + W / 2} ${a.y} L ${b.x - W / 2 - 4} ${b.y}`;
  if (to === "Obito" && from !== "RiscoModelo") {
    const side = from === "FaixaIdade" ? -1 : 1;
    return `M ${a.x} ${a.y + H / 2} Q ${a.x + side * 8} ${b.y} ${b.x + side * (W / 2 + 4)} ${b.y}`;
  }
  // Retas entre as bordas das caixas, encurtadas para a ponta da seta.
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const t1 = Math.min(Math.abs(W / 2 / (dx || 1e-9)), Math.abs(H / 2 / (dy || 1e-9)));
  const t2 = 1 - Math.min(Math.abs((W / 2 + 4) / (dx || 1e-9)), Math.abs((H / 2 + 4) / (dy || 1e-9)));
  return `M ${a.x + dx * t1} ${a.y + dy * t1} L ${a.x + dx * t2} ${a.y + dy * t2}`;
}

function NetworkDiagram({ prediction, arestas }: { prediction: AgentPrediction | null; arestas: Array<[string, string]> }) {
  const arrow = useId();
  const ev = prediction?.evidencias ?? {};
  const value: Record<NodeName, string | undefined> = {
    FaixaIdade: ev.FaixaIdade ? `${ev.FaixaIdade} anos` : undefined,
    Diagnostico: ev.Diagnostico,
    RiscoModelo: ev.RiscoModelo,
    Obito: prediction ? `P = ${formatPercent(prediction.p_obito)}` : undefined,
  };

  return (
    <svg viewBox="0 0 420 270" role="img" aria-label="Rede Bayesiana do agente: faixa de idade, diagnóstico e risco do modelo apontam para óbito" className="w-full">
      <defs>
        <marker id={arrow} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M 0 0 L 10 5 L 0 10 z" fill="#98a2b3" />
        </marker>
      </defs>
      {arestas.map(([from, to]) => (
        <path key={`${from}-${to}`} d={edgePath(from as NodeName, to as NodeName)} fill="none" stroke="#98a2b3" strokeWidth={1.6} markerEnd={`url(#${arrow})`} />
      ))}
      {(Object.keys(NODES) as NodeName[]).map((name) => {
        const n = NODES[name];
        const isQuery = name === "Obito";
        const observed = Boolean(value[name]) && !isQuery;
        return (
          <g key={name}>
            <rect
              x={n.x - W / 2}
              y={n.y - H / 2}
              width={W}
              height={H}
              rx={12}
              fill={isQuery ? "#f04461" : observed ? "#dff9f5" : "#ffffff"}
              stroke={isQuery ? "#f04461" : observed ? "#12b8a6" : "#cdd5df"}
              strokeDasharray={!isQuery && !observed ? "4 3" : undefined}
              strokeWidth={1.5}
            />
            <text x={n.x} y={n.y - 4} textAnchor="middle" fontSize={11} fontWeight={800} fill={isQuery ? "#fff" : "#101828"}>
              {n.label}
            </text>
            <text x={n.x} y={n.y + 12} textAnchor="middle" fontSize={10} fill={isQuery ? "#fff" : observed ? "#078b80" : "#98a2b3"}>
              {value[name] ?? (isQuery ? "—" : "marginalizado")}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function Simulator({ arestas }: { arestas: Array<[string, string]> }) {
  const [idade, setIdade] = useState("72");
  const [diagnostico, setDiagnostico] = useState<Diagnostico | "">("Cetoacidose");
  const [usarModelo, setUsarModelo] = useState(true);
  const { data, error, loading } = usePrediction(idade, diagnostico || null, usarModelo);
  const idadeId = useId();
  const modeloId = useId();

  return (
    <div className={GRID.wideLeft}>
      <Card>
        <CardHeader>
          <div>
            <CardTitle>Simular um paciente na admissão</CardTitle>
            <CardDescription>Informe a idade e o diagnóstico de admissão; o agente responde na hora.</CardDescription>
          </div>
          {loading && <Loader2 className="size-4 animate-spin text-faint" aria-label="Calculando" />}
        </CardHeader>
        <CardContent>
          <div className="grid gap-4 sm:grid-cols-[150px_1fr]">
            <div>
              <label htmlFor={idadeId} className="mb-1.5 block text-[11px] font-bold text-muted">
                Idade (anos)
              </label>
              <input
                id={idadeId}
                type="number"
                min={0}
                max={130}
                inputMode="numeric"
                value={idade}
                placeholder="não informada"
                onChange={(e) => setIdade(e.target.value)}
                className="h-9 w-full rounded-lg border border-line bg-surface px-3 text-sm text-ink tabular-nums shadow-sm outline-none focus-visible:border-brand focus-visible:ring-2 focus-visible:ring-brand/30"
              />
            </div>
            <div>
              <span className="mb-1.5 block text-[11px] font-bold text-muted">Diagnóstico de admissão (CID-10)</span>
              <Segmented<Diagnostico | "">
                label="Diagnóstico de admissão"
                value={diagnostico}
                onChange={setDiagnostico}
                options={[
                  { value: "Coma diabético", label: "Coma (E1x.0)" },
                  { value: "Cetoacidose", label: "Cetoacidose (E1x.1)" },
                  { value: "Outro diagnóstico", label: "Outro" },
                  { value: "", label: "Não definido" },
                ]}
              />
            </div>
          </div>

          <label htmlFor={modeloId} className="mt-4 flex w-fit cursor-pointer items-center gap-2 text-xs font-semibold text-muted">
            <input
              id={modeloId}
              type="checkbox"
              checked={usarModelo}
              onChange={(e) => setUsarModelo(e.target.checked)}
              className="size-4 accent-[#12b8a6]"
            />
            Usar a evidência da Regressão Logística (nó “Risco do modelo”)
          </label>

          <div className="mt-4 flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[11px] font-bold text-faint">Exemplos:</span>
            {EXEMPLOS.map((ex) => (
              <button
                key={ex.label}
                type="button"
                onClick={() => {
                  setIdade(ex.idade);
                  setDiagnostico(ex.diagnostico ?? "");
                  setUsarModelo(true);
                }}
                className="rounded-full border border-line bg-subtle px-2.5 py-1 text-[11px] font-semibold text-muted transition-colors hover:border-brand hover:text-brand-strong"
              >
                {ex.label}
              </button>
            ))}
          </div>

          <div className={cn("mt-5 border-t border-line pt-5 transition-opacity", loading && "opacity-60")}>
            {error ? (
              <p className="rounded-lg bg-coral-soft p-3 text-[13px] text-coral">{error}</p>
            ) : data ? (
              <Result data={data} />
            ) : (
              <p className="text-[13px] text-muted">Calculando…</p>
            )}
          </div>
        </CardContent>
      </Card>

      <div className="flex flex-col gap-3.5">
        <Card>
          <CardHeader>
            <div>
              <CardTitle>Rede Bayesiana do agente</CardTitle>
              <CardDescription>Verde: evidência observada · tracejado: marginalizado · vermelho: consulta</CardDescription>
            </div>
          </CardHeader>
          <CardContent>
            <NetworkDiagram prediction={error ? null : data} arestas={arestas} />
          </CardContent>
        </Card>
        <Card className="p-5 text-[12px] leading-relaxed text-[#475467]">
          <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-extrabold text-ink">
            <ShieldAlert className="size-4 text-amber" />
            Apoio à decisão, não diagnóstico
          </div>
          O agente indica quem merece mais atenção, com a probabilidade e o motivo. A decisão continua sendo da equipe de saúde, e a
          prioridade Baixa significa monitoramento de rotina, nunca menos que isso.
        </Card>
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------------- */
/* Interpretações dos gráficos                                             */

function prioridadesInfo(data: AgentResponse): ChartInfo {
  const [alta, media, baixa] = data.prioridades;
  return {
    how: "Para cada prioridade, a barra cinza é a fatia dos pacientes do teste e a colorida é a fatia dos óbitos. Quando a colorida é maior, o agente está concentrando os casos graves naquele nível.",
    insights: [
      <>
        A prioridade <strong>Alta</strong> reúne {formatPercent(alta.pct_pacientes)} dos pacientes e {formatPercent(alta.pct_obitos)} dos
        óbitos.
      </>,
      <>
        <strong>Alta + Média</strong> captam {formatPercent(alta.pct_obitos + media.pct_obitos)} dos óbitos olhando com mais atenção para{" "}
        {formatPercent(alta.pct_pacientes + media.pct_pacientes)} dos pacientes.
      </>,
    ],
    caveat: `A prioridade Baixa ainda contém ${formatPercent(baixa.pct_obitos)} dos óbitos (${formatNumber(baixa.obitos)}): o agente reduz, mas não elimina, o risco de deixar passar um caso grave.`,
    recorte: RECORTE,
  };
}

function calibracaoInfo(data: AgentResponse): ChartInfo {
  return {
    how: "Compara a probabilidade média prevista pela rede com a taxa de óbito que de fato aconteceu no teste, em cada prioridade. Barras parecidas indicam probabilidade bem calibrada.",
    insights: data.prioridades.map((p) => (
      <>
        {p.prioridade}: prevista {formatPercent(p.p_prevista, 2)} × real {formatPercent(p.taxa_real, 2)}.
      </>
    )),
    caveat: `A saída balanceada da Regressão Logística tem média de ${formatPercent(data.modelo.media_prevista)}, contra ${formatPercent(data.rede.taxa_real_teste, 2)} de óbitos reais: por isso ela entra na rede como evidência, e não como resposta final.`,
    recorte: RECORTE,
  };
}

function cenariosInfo(data: AgentResponse): ChartInfo {
  const alto = data.cenarios.reduce((a, b) => (b.p_obito > a.p_obito ? b : a));
  return {
    how: "Cada célula é um paciente hipotético: a cor e o número são a P(óbito) da rede com idade, diagnóstico e risco do modelo informados; o texto embaixo é a prioridade recomendada.",
    insights: [
      <>
        O maior risco da grade é <strong>{alto.diagnostico.toLowerCase()} aos {alto.idade} anos</strong>: {formatPercent(alto.p_obito)}.
      </>,
      <>A idade é o fator que mais pesa; coma e cetoacidose antecipam a prioridade Alta para faixas mais jovens.</>,
    ],
    caveat: "Células com poucos pacientes no treino são suavizadas em direção à taxa da faixa de idade e do diagnóstico, por isso a grade não é perfeitamente monótona.",
    recorte: RECORTE,
  };
}

function oddsInfo(data: AgentResponse): ChartInfo {
  return {
    how: "Odds Ratio ajustado da regressão com idade e diagnóstico: quanto a chance de óbito é multiplicada mantendo a outra variável constante. A linha tracejada é OR = 1 (sem efeito); a barra é o IC 95%.",
    insights: data.modelo.odds_ratios.map((o) => (
      <>
        {o.variavel}: OR {dec(o.or, 2)} (IC 95% {dec(o.ic_inf, 2)}–{dec(o.ic_sup, 2)}).
      </>
    )),
    caveat: "Sem o ajuste pela idade, a cetoacidose parece pouco grave (ela ocorre em pacientes jovens): é um caso de confundimento.",
    recorte: RECORTE,
  };
}

/* ----------------------------------------------------------------------- */

function About({ data }: { data: AgentResponse }) {
  const steps = [
    {
      icon: <Eye />,
      title: "Perceber",
      text: "Recebe o que se sabe na admissão: idade, diagnóstico de admissão (coma, cetoacidose ou outro, pelo 4º caractere do CID) e a probabilidade estimada pela Regressão Logística.",
    },
    {
      icon: <Brain />,
      title: "Raciocinar",
      text: "Uma Rede Bayesiana combina as três evidências e calcula P(óbito | evidências) por inferência exata, mesmo com evidência faltando.",
    },
    {
      icon: <Zap />,
      title: "Agir",
      text: `Converte a probabilidade em prioridade de monitoramento: Baixa (< ${formatPercent(data.limiares.media)}), Média ou Alta (≥ ${formatPercent(data.limiares.alta)}, o dobro da média).`,
    },
  ];
  return (
    <Card className="overflow-hidden">
      <div className="h-1 bg-[linear-gradient(90deg,#12b8a6,#4f7cff)]" />
      <div className="grid gap-6 p-6 wide:grid-cols-[1fr_1.35fr]">
        <div className="text-[13px] leading-relaxed text-[#475467]">
          <h2 className="text-base font-extrabold text-ink">O que este agente faz</h2>
          <p className="mt-2">
            Estima, <strong className="text-ink">no momento da internação</strong>, o risco de óbito hospitalar de pacientes internados por
            diabetes (CID-10 E10–E14) e recomenda a <strong className="text-ink">prioridade de monitoramento</strong>. Foi treinado com{" "}
            {formatNumber(data.base.internacoes)} internações do SIH/SUS (São Paulo, 2025), das quais {formatNumber(data.base.obitos)} terminaram
            em óbito ({formatPercent(data.base.taxa, 2)}).
          </p>
          <p className="mt-2">
            Só entram variáveis conhecidas na admissão: tempo de permanência, UTI e amputação ficaram de fora para evitar vazamento de dados. É
            uma ferramenta acadêmica do Projeto Integrador de IA e Ciência de Dados.
          </p>
        </div>
        <ol className="grid gap-3 sm:grid-cols-3">
          {steps.map((s, i) => (
            <li key={s.title} className="rounded-[14px] border border-line bg-subtle p-4">
              <span className="grid size-8 place-items-center rounded-[10px] bg-brand-soft text-brand-strong [&_svg]:size-4">{s.icon}</span>
              <div className="mt-3 text-[10px] font-extrabold tracking-[0.6px] text-faint uppercase">Passo {i + 1}</div>
              <h3 className="text-sm font-extrabold text-ink">{s.title}</h3>
              <p className="mt-1 text-xs leading-relaxed text-muted">{s.text}</p>
            </li>
          ))}
        </ol>
      </div>
    </Card>
  );
}

function Limitations({ data }: { data: AgentResponse }) {
  const baixa = data.prioridades.find((p) => p.prioridade === "Baixa");
  const items = [
    <>
      A prioridade Baixa ainda contém {formatPercent(baixa?.pct_obitos)} dos óbitos do teste: o agente apoia a triagem, não a substitui.
    </>,
    <>
      Precisão de {formatPercent(data.modelo.precisao)} no limiar 0,5: de cada 100 alertas, poucos são óbitos reais. É cerca do dobro da taxa de
      base, o esperado num desfecho raro — serve para priorizar, não para diagnosticar.
    </>,
    <>
      Dados administrativos não trazem exames, sinais vitais nem comorbidades; o diagnóstico principal é registrado no faturamento (na alta).
    </>,
    <>Validação apenas interna (SUS, São Paulo, 2025); os cortes de prioridade (1× e 2× a média) não foram validados clinicamente.</>,
  ];
  return (
    <Card className="mt-3.5 p-6">
      <h2 className="flex items-center gap-2 text-base font-extrabold text-ink">
        <ShieldAlert className="size-4 text-amber" />
        Limitações e uso responsável
      </h2>
      <ul className="mt-4 grid grid-cols-1 gap-x-8 gap-y-2.5 text-[13px] leading-relaxed text-[#475467] nav:grid-cols-2">
        {items.map((item, i) => (
          <li key={i} className="flex gap-2.5">
            <span className="mt-2 size-1.5 shrink-0 rounded-full bg-amber" />
            <span>{item}</span>
          </li>
        ))}
      </ul>
      <p className="mt-5 border-t border-line pt-3 text-[11px] leading-relaxed text-faint">
        <strong className="text-muted">Como as métricas foram calculadas:</strong> divisão estratificada 80/20 ({formatNumber(data.base.treino)}{" "}
        internações de treino, {formatNumber(data.base.teste)} de teste com {formatNumber(data.base.obitos_teste)} óbitos, random_state = 42).
        Modelo e rede são treinados só no treino; as métricas acima são do teste. Os valores diferem levemente dos do notebook porque o banco
        não guarda a ordem original das linhas dos CSVs, e a ordem muda quais internações caem no teste.
      </p>
    </Card>
  );
}

function FiltersNotice() {
  const { activeCount } = useFilters();
  if (!activeCount) return null;
  return (
    <p className="mb-3.5 rounded-lg border border-line bg-surface px-3.5 py-2.5 text-xs text-muted">
      Os filtros selecionados nas outras páginas não se aplicam aqui: o agente foi treinado com a base completa.
    </p>
  );
}

/** Página do agente de IA. */
export default function Agent() {
  // Sem filtros: o agente é um modelo treinado na base inteira.
  const state = useApi<AgentResponse>("/agent/");
  const alta = state.data?.prioridades.find((p) => p.prioridade === "Alta");

  return (
    <PageState {...state}>
      {(data) => (
        <>
          <FiltersNotice />
          <About data={data} />

          <div className="mt-3.5">
            <Simulator arestas={data.rede.arestas} />
          </div>

          <h2 className="mt-8 mb-3 text-lg font-extrabold tracking-[-0.3px] text-ink">Como o agente se saiu no teste</h2>
          <div className={GRID.kpis}>
            <KpiCard
              label="AUC — Regressão Logística"
              value={dec(data.modelo.auc, 3)}
              trend={`sens. ${formatPercent(data.modelo.sensibilidade)} · esp. ${formatPercent(data.modelo.especificidade)}`}
            />
            <KpiCard label="AUC — Rede Bayesiana" value={dec(data.rede.auc, 3)} trend={`sem o nó do modelo: ${dec(data.rede.auc_sem_modelo, 3)}`} />
            <KpiCard
              label="Óbitos na prioridade Alta"
              value={formatPercent(alta?.pct_obitos)}
              trend={`com ${formatPercent(alta?.pct_pacientes)} dos pacientes`}
            />
            <KpiCard label="Brier score da rede" value={dec(data.rede.brier, 4)} trend={`modelo sozinho: ${dec(data.modelo.brier, 4)}`} />
          </div>

          <div className={GRID.two}>
            <ChartCard
              title="Onde estão os óbitos, por prioridade"
              description="% dos pacientes × % dos óbitos do conjunto de teste em cada nível"
              figure={data.fig_prioridades}
              height={320}
              info={prioridadesInfo(data)}
            />
            <ChartCard
              title="Calibração: prevista × real"
              description="P(óbito) média da rede e taxa real de óbito no teste"
              figure={data.fig_calibracao}
              height={320}
              info={calibracaoInfo(data)}
            />
          </div>

          <div className={GRID.wideLeft}>
            <ChartCard
              title="Como cada evidência muda a recomendação"
              description="P(óbito) da rede e prioridade para cada idade e diagnóstico"
              figure={data.fig_cenarios}
              layout={{ xaxis: { showgrid: false }, yaxis: { showgrid: false } }}
              height={300}
              info={cenariosInfo(data)}
            />
            <ChartCard
              title="Odds Ratio ajustado"
              description="Efeito de cada variável na chance de óbito (IC 95%)"
              figure={data.fig_odds_ratios}
              layout={{ yaxis: { showgrid: false } }}
              height={300}
              info={oddsInfo(data)}
            />
          </div>

          <Limitations data={data} />
        </>
      )}
    </PageState>
  );
}
