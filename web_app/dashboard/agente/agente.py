"""
Agente de priorização de monitoramento — mesma lógica do notebook
`TRAB_IA_DADOS_PI_v3.ipynb` (seções 10 e 11), agora rodando dentro da API.

Componentes
-----------
1. **ML — Regressão Logística final** (`IDADE/10` + `DIAG_ADMISSAO` em one-hot,
   padronização, `class_weight='balanced'`), treinada só no conjunto de
   treino (divisão estratificada 80/20, `random_state=42`).
2. **IA — Rede Bayesiana** com os nós FaixaIdade → Diagnostico,
   (FaixaIdade, Diagnostico) → RiscoModelo e (FaixaIdade, Diagnostico,
   RiscoModelo) → Obito. As CPTs são estimadas por contagem no treino com
   suavização de m pseudo-observações, exatamente como no notebook.
3. **Decisão** — P(óbito | evidências) vira prioridade Baixa / Média / Alta
   (1× e 2× a taxa de óbito do treino).

A inferência é exata: a rede tem só 4 nós discretos (6 × 3 × 5 × 2 = 180
estados), então somamos a distribuição conjunta sobre as variáveis não
observadas — o mesmo resultado da Eliminação de Variáveis do pgmpy usada no
notebook. Tudo roda só com o núcleo do numpy (ver `ml.py`).

O agente é treinado uma única vez por processo, na primeira requisição, a
partir da tabela `atendimentos_diabetes` (cerca de 1 s), e fica em memória.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass, field

import numpy as np
from django.db import connection

from .ml import (
    RegressaoLogisticaBalanceada,
    brier,
    matriz_confusao,
    odds_ratios,
    roc_auc,
    train_test_split_estratificado,
)

# ---------------------------------------------------------------------------
# Estados da rede (iguais aos do notebook, seção 11.1)
# ---------------------------------------------------------------------------
FAIXAS_BINS = [-1, 17, 39, 59, 69, 79, 200]  # pd.cut: intervalos fechados à direita
FAIXAS = ["0-17", "18-39", "40-59", "60-69", "70-79", "80+"]
DIAGNOSTICOS = ["Coma diabético", "Cetoacidose", "Outro diagnóstico"]
RISCOS = ["Muito baixo", "Baixo", "Moderado", "Alto", "Muito alto"]
CORTES_RISCO = [0.30, 0.45, 0.60, 0.75]  # "Moderado" contém o limiar ótimo 0,5
M_SUAV = 10  # pseudo-observações de suavização das CPTs

ARESTAS = [
    ("FaixaIdade", "Diagnostico"),
    ("FaixaIdade", "RiscoModelo"),
    ("Diagnostico", "RiscoModelo"),
    ("FaixaIdade", "Obito"),
    ("Diagnostico", "Obito"),
    ("RiscoModelo", "Obito"),
]

RECOMENDACAO = {
    "Alta": (
        "Monitoramento intensivo: reavaliação clínica e glicêmica em intervalos curtos, atenção a sinais "
        "de piora (nível de consciência, hidratação, distúrbios ácido-base) e avaliar com a equipe médica "
        "a necessidade de leito de maior complexidade."
    ),
    "Média": (
        "Monitoramento reforçado: reavaliações mais frequentes que a rotina e escalonamento para a equipe "
        "médica se houver piora."
    ),
    "Baixa": "Monitoramento de rotina, conforme o protocolo da unidade.",
}

ORDEM_PRIORIDADE = ["Alta", "Média", "Baixa"]


# ---------------------------------------------------------------------------
# Dados e discretização
# ---------------------------------------------------------------------------
def carregar_base():
    """
    Lê só as colunas usadas pelo modelo, numa ordem fixa: a dos arquivos
    mensais do notebook (ordem alfabética: 10, 11, 12, 1, 2, ..., 9) e, dentro
    do mês, o número da AIH. A divisão treino/teste depende da ordem das
    linhas; o Postgres não guarda a ordem original dos CSVs, por isso a
    divisão (e as métricas de teste) diferem um pouco das do notebook, mas
    são sempre as mesmas a cada execução.
    """
    with connection.cursor() as cur:
        cur.execute(
            'SELECT "DIAG_PRINC", "IDADE", "DEF_IDADE_ANOS", "MORTE" FROM atendimentos_diabetes '
            # ETLSIH.ST_SP_2025_10_t.csv vem antes de ..._1_t.csv ('0' < '_'): meses 10, 11, 12, 1, ..., 9.
            'ORDER BY CASE WHEN "MES_CMPT" >= 10 THEN "MES_CMPT" - 10 ELSE "MES_CMPT" + 2 END, '
            '"N_AIH", "SEQUENCIA", "DT_INTER", "DT_SAIDA"'
        )
        linhas = cur.fetchall()

    def num(v):
        try:
            return float(v)
        except (TypeError, ValueError):
            return None

    cids, idades, mortes = [], [], []
    for diag, idade, idade_anos, morte in linhas:
        # Seção 4.5: IDADE vem na unidade de COD_IDADE (dias/meses/anos); vale a idade já em anos.
        idade = num(idade_anos) if num(idade_anos) is not None else num(idade)
        morte = num(morte)
        if idade is None or morte is None:
            continue
        cids.append(str(diag).strip().upper().replace(".", ""))
        idades.append(idade)
        mortes.append(int(morte))

    # Seção 10.1: diagnóstico de admissão pelo 4º caractere do CID (E10.0 coma, E10.1 cetoacidose).
    diag = np.array(
        ["Coma diabético" if c[3:4] == "0" else "Cetoacidose" if c[3:4] == "1" else "Outro diagnóstico" for c in cids]
    )
    return np.array(idades), diag, np.array(mortes)


def matriz_modelo(idade, diagnostico) -> np.ndarray:
    """Variáveis da Regressão Logística final: one-hot (ref.: Outro diagnóstico) + IDADE/10."""
    idade = np.asarray(idade, dtype=float)
    diagnostico = np.asarray(diagnostico)
    return np.column_stack(
        [(diagnostico == "Cetoacidose").astype(float), (diagnostico == "Coma diabético").astype(float), idade / 10]
    )


def indice_faixa(idade) -> np.ndarray:
    """Índice da faixa de idade, igual a `pd.cut(idade, FAIXAS_BINS)`; acima de 200 cai em 80+."""
    return np.minimum(np.searchsorted(FAIXAS_BINS[1:], idade, side="left"), len(FAIXAS) - 1)


def indice_risco(p) -> np.ndarray:
    return np.searchsorted(CORTES_RISCO, p, side="right")


def faixa_idade(idade: float) -> str:
    return FAIXAS[int(indice_faixa(idade))]


def nivel_risco(p: float) -> str:
    return RISCOS[int(indice_risco(p))]


# ---------------------------------------------------------------------------
# Rede Bayesiana
# ---------------------------------------------------------------------------
def _distribuicao(codigos: np.ndarray, k: int, prior=None, m: float = M_SUAV) -> np.ndarray:
    """Frequência relativa suavizada em direção a `prior` com m pseudo-observações (notebook, 11.2)."""
    cont = np.bincount(codigos, minlength=k).astype(float)
    if prior is None:
        return cont / cont.sum()
    return (cont + m * prior) / (cont.sum() + m)


@dataclass
class RedeBayesiana:
    p_faixa: np.ndarray  # P(F)              [6]
    p_diag: np.ndarray  # P(D | F)           [6, 3]
    p_risco: np.ndarray  # P(R | F, D)       [6, 3, 5]
    p_obito: np.ndarray  # P(O=Sim | F, D, R) [6, 3, 5]
    n_treino: np.ndarray  # n de treino por (F, D, R)
    obitos_treino: np.ndarray

    @classmethod
    def estimar(cls, f: np.ndarray, d: np.ndarray, r: np.ndarray, o: np.ndarray) -> "RedeBayesiana":
        """f, d, r: códigos dos estados; o: 0/1 (óbito). Só com dados de treino."""
        p_obito_global = _distribuicao(o, 2)
        p_risco_global = _distribuicao(r, 5)
        p_diag_global = _distribuicao(d, 3)

        p_faixa = _distribuicao(f, 6)
        p_diag = np.zeros((6, 3))
        p_risco = np.zeros((6, 3, 5))
        p_obito = np.zeros((6, 3, 5))
        n = np.zeros((6, 3, 5), dtype=int)
        obitos = np.zeros((6, 3, 5), dtype=int)
        for i in range(6):
            mf = f == i
            p_diag[i] = _distribuicao(d[mf], 3, p_diag_global)
            for j in range(3):
                mfd = mf & (d == j)
                # RiscoModelo é quase determinístico dado (F, D): m = 1.
                p_risco[i, j] = _distribuicao(r[mfd], 5, p_risco_global, m=1)
                prior_obito = _distribuicao(o[mfd], 2, p_obito_global)
                for k in range(5):
                    m = mfd & (r == k)
                    p_obito[i, j, k] = _distribuicao(o[m], 2, prior_obito)[1]
                    n[i, j, k] = int(m.sum())
                    obitos[i, j, k] = int(o[m].sum())
        return cls(p_faixa, p_diag, p_risco, p_obito, n, obitos)

    def consultar(self, faixa: str | None = None, diagnostico: str | None = None, risco: str | None = None) -> float:
        """P(Obito = Sim | evidências) por enumeração exata da conjunta; evidência ausente é marginalizada."""
        mf = np.ones(6) if faixa is None else np.eye(6)[FAIXAS.index(faixa)]
        md = np.ones(3) if diagnostico is None else np.eye(3)[DIAGNOSTICOS.index(diagnostico)]
        mr = np.ones(5) if risco is None else np.eye(5)[RISCOS.index(risco)]
        conjunta = (self.p_faixa * mf)[:, None, None] * (self.p_diag * md)[:, :, None] * (self.p_risco * mr)
        return float((conjunta * self.p_obito).sum() / conjunta.sum())


# ---------------------------------------------------------------------------
# Agente
# ---------------------------------------------------------------------------
@dataclass
class Agente:
    modelo: RegressaoLogisticaBalanceada
    rede: RedeBayesiana
    taxa_treino: float
    resumo: dict = field(default_factory=dict)

    @property
    def limiar_media(self) -> float:
        return self.taxa_treino

    @property
    def limiar_alta(self) -> float:
        return 2 * self.taxa_treino

    def decidir(self, p: float) -> str:
        if p >= self.limiar_alta:
            return "Alta"
        return "Média" if p >= self.limiar_media else "Baixa"

    def prob_modelo(self, idade: float, diagnostico: str) -> float:
        return float(self.modelo.predict_proba1(matriz_modelo([idade], [diagnostico]))[0])

    def avaliar(self, idade: float | None, diagnostico: str | None, usar_modelo: bool = True) -> dict:
        """Ciclo perceber → raciocinar → agir para um paciente."""
        if diagnostico is not None and diagnostico not in DIAGNOSTICOS:
            raise ValueError(f"diagnóstico deve ser um de {DIAGNOSTICOS}")

        # 1) Perceber: monta as evidências disponíveis
        prob = None
        if usar_modelo and idade is not None and diagnostico is not None:
            prob = self.prob_modelo(idade, diagnostico)
        evidencias = {}
        if idade is not None:
            evidencias["FaixaIdade"] = faixa_idade(idade)
        if diagnostico is not None:
            evidencias["Diagnostico"] = diagnostico
        if prob is not None:
            evidencias["RiscoModelo"] = nivel_risco(prob)

        # 2) Raciocinar: inferência na Rede Bayesiana
        p = self.rede.consultar(evidencias.get("FaixaIdade"), evidencias.get("Diagnostico"), evidencias.get("RiscoModelo"))

        # Diagnóstico ausente: mostra o que a rede supõe, P(diagnóstico | idade).
        p_diag = None
        if diagnostico is None and idade is not None:
            linha = self.rede.p_diag[FAIXAS.index(evidencias["FaixaIdade"])]
            p_diag = {dg: float(v) for dg, v in zip(DIAGNOSTICOS, linha)}

        # 3) Agir: decisão + recomendação
        prioridade = self.decidir(p)
        return {
            "entrada": {"idade": idade, "diagnostico": diagnostico, "usar_modelo": usar_modelo},
            "evidencias": evidencias,
            "prob_modelo": prob,
            "p_obito": p,
            "risco_vs_media": p / self.taxa_treino,
            "taxa_media": self.taxa_treino,
            "prioridade": prioridade,
            "recomendacao": RECOMENDACAO[prioridade],
            "p_diagnostico_dada_idade": p_diag,
            "limiares": {"media": self.limiar_media, "alta": self.limiar_alta},
        }


def treinar() -> Agente:
    idade, diag, y = carregar_base()
    X = matriz_modelo(idade, diag)
    idx_tr, idx_te = train_test_split_estratificado(y, test_size=0.2, random_state=42)

    # ---- ML: Regressão Logística final (seção 11.1) ----
    modelo = RegressaoLogisticaBalanceada().fit(X[idx_tr], y[idx_tr])
    prob = modelo.predict_proba1(X)

    # ---- Discretização e Rede Bayesiana (seções 11.1 e 11.2) ----
    f = indice_faixa(idade)
    d = np.array([DIAGNOSTICOS.index(v) for v in diag])
    r = indice_risco(prob)
    rede = RedeBayesiana.estimar(f[idx_tr], d[idx_tr], r[idx_tr], y[idx_tr])
    taxa_treino = float(y[idx_tr].mean())
    agente = Agente(modelo, rede, taxa_treino)

    # ---- Avaliação no teste (seção 11.6) ----
    yt = y[idx_te]
    p_modelo = prob[idx_te]
    p_rede = rede.p_obito[f[idx_te], d[idx_te], r[idx_te]]  # evidência completa = valor da CPT
    sem_modelo = np.array(
        [[rede.consultar(FAIXAS[i], DIAGNOSTICOS[j]) for j in range(3)] for i in range(6)]
    )
    p_rede_sem_modelo = sem_modelo[f[idx_te], d[idx_te]]
    prioridade = np.array([agente.decidir(p) for p in p_rede])

    tn, fp, fn, tp = matriz_confusao(yt, (p_modelo >= 0.5).astype(int))
    total_obitos = int(yt.sum())
    por_prioridade = []
    for nivel in ORDEM_PRIORIDADE:
        m = prioridade == nivel
        por_prioridade.append(
            {
                "prioridade": nivel,
                "pacientes": int(m.sum()),
                "obitos": int(yt[m].sum()),
                "pct_pacientes": float(m.mean()),
                "pct_obitos": float(yt[m].sum() / total_obitos) if total_obitos else 0.0,
                "taxa_real": float(yt[m].mean()) if m.any() else None,
                "p_prevista": float(p_rede[m].mean()) if m.any() else None,
            }
        )

    # ---- Cenários (seção 11.5) ----
    cenarios = []
    for dg in DIAGNOSTICOS:
        for anos in [20, 35, 50, 65, 75, 85]:
            res = agente.avaliar(anos, dg)
            cenarios.append(
                {"idade": anos, "diagnostico": dg, "prob_modelo": res["prob_modelo"],
                 "risco_modelo": res["evidencias"]["RiscoModelo"], "p_obito": res["p_obito"], "prioridade": res["prioridade"]}
            )

    # ---- Taxa observada por faixa e por diagnóstico (base completa) ----
    taxa_faixa = [{"faixa": fx, "n": int((f == i).sum()), "taxa": float(y[f == i].mean())} for i, fx in enumerate(FAIXAS)]
    taxa_diag = [
        {"diagnostico": dg, "n": int((d == j).sum()), "taxa": float(y[d == j].mean()), "idade_media": float(idade[d == j].mean())}
        for j, dg in enumerate(DIAGNOSTICOS)
    ]

    # ---- CPT do nó Óbito: combinações com dados no treino (seção 11.3) ----
    cpt = [
        {"faixa": FAIXAS[i], "diagnostico": DIAGNOSTICOS[j], "risco_modelo": RISCOS[k], "n": int(rede.n_treino[i, j, k]),
         "obitos": int(rede.obitos_treino[i, j, k]), "p_obito": float(rede.p_obito[i, j, k])}
        for i in range(6) for j in range(3) for k in range(5) if rede.n_treino[i, j, k] > 0
    ]

    agente.resumo = {
        "base": {
            "internacoes": int(len(y)),
            "obitos": int(y.sum()),
            "taxa": float(y.mean()),
            "treino": int(len(idx_tr)),
            "teste": int(len(idx_te)),
            "obitos_teste": total_obitos,
            "taxa_treino": taxa_treino,
        },
        "modelo": {
            "auc": roc_auc(yt, p_modelo),
            "sensibilidade": tp / (tp + fn),
            "especificidade": tn / (tn + fp),
            "precisao": tp / (tp + fp) if tp + fp else 0.0,
            "media_prevista": float(p_modelo.mean()),
            "brier": brier(yt, p_modelo),
            "odds_ratios": odds_ratios(
                X, y, ["Cetoacidose (ref.: outro diagnóstico)", "Coma diabético (ref.: outro diagnóstico)", "Idade (a cada +10 anos)"]
            ),
        },
        "rede": {
            "auc": roc_auc(yt, p_rede),
            "auc_sem_modelo": roc_auc(yt, p_rede_sem_modelo),
            "brier": brier(yt, p_rede),
            "brier_sem_modelo": brier(yt, p_rede_sem_modelo),
            "media_prevista": float(p_rede.mean()),
            "taxa_real_teste": float(yt.mean()),
            "arestas": ARESTAS,
            "estados": {"FaixaIdade": FAIXAS, "Diagnostico": DIAGNOSTICOS, "RiscoModelo": RISCOS, "Obito": ["Não", "Sim"]},
            "cortes_risco": CORTES_RISCO,
            "suavizacao": M_SUAV,
            "cpt_obito": cpt,
        },
        "prioridades": por_prioridade,
        "limiares": {"media": agente.limiar_media, "alta": agente.limiar_alta},
        "recomendacoes": RECOMENDACAO,
        "cenarios": cenarios,
        "taxa_por_faixa": taxa_faixa,
        "taxa_por_diagnostico": taxa_diag,
    }
    return agente


_agente: Agente | None = None
_lock = threading.Lock()


def obter_agente() -> Agente:
    """Treina na primeira chamada e reaproveita nas seguintes (thread-safe)."""
    global _agente
    if _agente is None:
        with _lock:
            if _agente is None:
                _agente = treinar()
    return _agente
