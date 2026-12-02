"""
Endpoints do agente de IA (página "Agente de IA" do dashboard).

- `GET /api/agent/`         -> como o agente foi construído e como se saiu no
                               teste: métricas, prioridades, cenários e figuras.
- `GET /api/agent/predict/` -> roda o ciclo perceber → raciocinar → agir para
                               um paciente: `?idade=72&diagnostico=Cetoacidose`
                               (`diagnostico` e `idade` podem faltar;
                               `modelo=0` ignora a evidência da Regressão Logística).

O agente usa a base inteira (não responde aos filtros globais): ele é um
modelo treinado, não um recorte descritivo.
"""

import plotly.graph_objects as go
from rest_framework.response import Response
from rest_framework.views import APIView

from ..agente import DIAGNOSTICOS, obter_agente
from .api_views import AMBER, CORAL, TEAL

COR_PRIORIDADE = {"Alta": CORAL, "Média": AMBER, "Baixa": TEAL}
CINZA = "#98a2b3"


def _fig_prioridades(prioridades):
    """Onde estão os óbitos do teste: % dos pacientes × % dos óbitos em cada prioridade."""
    niveis = [p["prioridade"] for p in prioridades]
    fig = go.Figure(
        [
            go.Bar(
                name="% dos pacientes",
                x=niveis,
                y=[100 * p["pct_pacientes"] for p in prioridades],
                marker_color=CINZA,
                customdata=[p["pacientes"] for p in prioridades],
                texttemplate="%{y:.1f}%",
                textposition="outside",
                cliponaxis=False,
                hovertemplate="<b>Prioridade %{x}</b><br>%{y:.1f}% dos pacientes (%{customdata:,})<extra></extra>",
            ),
            go.Bar(
                name="% dos óbitos",
                x=niveis,
                y=[100 * p["pct_obitos"] for p in prioridades],
                marker_color=[COR_PRIORIDADE[n] for n in niveis],
                customdata=[p["obitos"] for p in prioridades],
                texttemplate="%{y:.1f}%",
                textposition="outside",
                cliponaxis=False,
                hovertemplate="<b>Prioridade %{x}</b><br>%{y:.1f}% dos óbitos (%{customdata:,})<extra></extra>",
            ),
        ]
    )
    fig.update_layout(barmode="group", yaxis=dict(ticksuffix="%"))
    return fig


def _fig_calibracao(prioridades, taxa):
    """Calibração: P(óbito) prevista pela rede × taxa real de óbito no teste."""
    niveis = [p["prioridade"] for p in prioridades]
    fig = go.Figure(
        [
            go.Bar(
                name="Prevista pela rede",
                x=niveis,
                y=[100 * (p["p_prevista"] or 0) for p in prioridades],
                marker_color="#c9d6ff",
                texttemplate="%{y:.1f}%",
                textposition="outside",
                cliponaxis=False,
                hovertemplate="<b>Prioridade %{x}</b><br>Prevista: %{y:.2f}%<extra></extra>",
            ),
            go.Bar(
                name="Real (teste)",
                x=niveis,
                y=[100 * (p["taxa_real"] or 0) for p in prioridades],
                marker_color=[COR_PRIORIDADE[n] for n in niveis],
                texttemplate="%{y:.1f}%",
                textposition="outside",
                cliponaxis=False,
                hovertemplate="<b>Prioridade %{x}</b><br>Real: %{y:.2f}%<extra></extra>",
            ),
        ]
    )
    fig.add_hline(
        y=100 * taxa,
        line=dict(color="#475467", dash="dash", width=1),
        annotation_text=f"média geral {100 * taxa:.1f}%",
        annotation_position="top left",
        annotation_font=dict(size=10, color="#475467"),
    )
    fig.update_layout(barmode="group", yaxis=dict(ticksuffix="%"))
    return fig


def _fig_cenarios(cenarios):
    """P(óbito) da rede para cada idade × diagnóstico, com a prioridade escrita na célula."""
    idades = sorted({c["idade"] for c in cenarios})
    por = {(c["diagnostico"], c["idade"]): c for c in cenarios}
    z = [[100 * por[(dg, i)]["p_obito"] for i in idades] for dg in DIAGNOSTICOS]
    texto = [[f"{100 * por[(dg, i)]['p_obito']:.1f}%<br>{por[(dg, i)]['prioridade']}" for i in idades] for dg in DIAGNOSTICOS]
    extra = [[[por[(dg, i)]["prob_modelo"], por[(dg, i)]["risco_modelo"]] for i in idades] for dg in DIAGNOSTICOS]
    fig = go.Figure(
        go.Heatmap(
            x=[f"{i} anos" for i in idades],
            y=DIAGNOSTICOS,
            z=z,
            text=texto,
            texttemplate="%{text}",
            customdata=extra,
            colorscale=[[0, "#fff5f6"], [0.35, "#fbb4c0"], [1, CORAL]],
            showscale=False,
            xgap=3,
            ygap=3,
            hovertemplate=(
                "<b>%{y}, %{x}</b><br>P(óbito) da rede: %{z:.1f}%<br>"
                "Saída do modelo: %{customdata[0]:.2f} (%{customdata[1]})<extra></extra>"
            ),
        )
    )
    fig.update_layout(yaxis=dict(autorange="reversed"), xaxis=dict(side="top"))
    return fig


def _fig_odds_ratios(ors):
    """Forest plot do OR ajustado (escala log) com IC 95%."""
    ors = sorted(ors, key=lambda o: o["or"])
    fig = go.Figure(
        go.Scatter(
            x=[o["or"] for o in ors],
            y=[o["variavel"] for o in ors],
            mode="markers+text",
            marker=dict(color=CORAL, size=11),
            error_x=dict(
                type="data",
                symmetric=False,
                array=[o["ic_sup"] - o["or"] for o in ors],
                arrayminus=[o["or"] - o["ic_inf"] for o in ors],
                color=CORAL,
                thickness=2,
                width=6,
            ),
            text=[f"{o['or']:.2f}" for o in ors],
            textposition="top center",
            customdata=[[o["ic_inf"], o["ic_sup"]] for o in ors],
            hovertemplate="<b>%{y}</b><br>OR %{x:.2f} (IC 95% %{customdata[0]:.2f}–%{customdata[1]:.2f})<extra></extra>",
        )
    )
    fig.add_vline(x=1, line=dict(color="#475467", dash="dash", width=1))
    fig.update_layout(xaxis=dict(type="log", title=dict(text="Odds Ratio ajustado (escala log)")), showlegend=False)
    return fig


class AgentAPIView(APIView):
    """Como o agente funciona e como se saiu no conjunto de teste."""

    def get(self, request):
        agente = obter_agente()
        r = agente.resumo
        return Response(
            {
                **r,
                "fig_prioridades": _fig_prioridades(r["prioridades"]).to_plotly_json(),
                "fig_calibracao": _fig_calibracao(r["prioridades"], r["base"]["taxa_treino"]).to_plotly_json(),
                "fig_cenarios": _fig_cenarios(r["cenarios"]).to_plotly_json(),
                "fig_odds_ratios": _fig_odds_ratios(r["modelo"]["odds_ratios"]).to_plotly_json(),
            }
        )


class AgentPredictAPIView(APIView):
    """Recomendação de prioridade para um paciente."""

    def get(self, request):
        idade_txt = (request.query_params.get("idade") or "").strip().replace(",", ".")
        diagnostico = (request.query_params.get("diagnostico") or "").strip() or None
        usar_modelo = request.query_params.get("modelo", "1") not in ("0", "false", "nao", "não")

        idade = None
        if idade_txt:
            try:
                idade = float(idade_txt)
            except ValueError:
                return Response({"erro": "Idade inválida: informe um número de anos."}, status=400)
            if not 0 <= idade <= 130:
                return Response({"erro": "Idade deve estar entre 0 e 130 anos."}, status=400)
        if diagnostico is not None and diagnostico not in DIAGNOSTICOS:
            return Response({"erro": f"Diagnóstico deve ser um de: {', '.join(DIAGNOSTICOS)}."}, status=400)

        return Response(obter_agente().avaliar(idade, diagnostico, usar_modelo))
