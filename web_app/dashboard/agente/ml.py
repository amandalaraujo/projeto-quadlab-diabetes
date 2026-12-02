"""
Peças de ML do notebook reimplementadas só com o núcleo do numpy.

Por quê: no Windows com Smart App Control ligado, as DLLs de `numpy.random`,
scipy e scikit-learn são bloqueadas, e pandas/scikit-learn nem chegam a
importar. Aqui ficam versões fiéis do que o notebook usa:

- `train_test_split(..., test_size=0.2, random_state=42, stratify=y)`:
  mesmo algoritmo do `StratifiedShuffleSplit` do scikit-learn, com o mesmo
  gerador (Mersenne Twister do `numpy.random.RandomState`). Produz exatamente
  os mesmos índices de treino e teste.
- `StandardScaler` + `LogisticRegression(class_weight='balanced')` (L2, C=1):
  mesmo problema de otimização, resolvido pelo método de Newton.
- AUC-ROC, Brier score, matriz de confusão e Odds Ratio com IC 95% (Wald).
"""

from __future__ import annotations

import math
import random

import numpy as np


# ---------------------------------------------------------------------------
# Gerador igual ao numpy.random.RandomState(seed) (MT19937, semeadura legada)
# ---------------------------------------------------------------------------
class RandomStateLegado:
    def __init__(self, seed: int):
        mt = [0] * 624
        mt[0] = seed & 0xFFFFFFFF
        for i in range(1, 624):
            mt[i] = (1812433253 * (mt[i - 1] ^ (mt[i - 1] >> 30)) + i) & 0xFFFFFFFF
        # O `random` do Python também é MT19937: carregamos o mesmo estado.
        self._rng = random.Random()
        self._rng.setstate((3, tuple(mt) + (624,), None))

    def _uint32(self) -> int:
        return self._rng.getrandbits(32)

    def _intervalo(self, maximo: int) -> int:
        """`random_interval` do numpy: inteiro uniforme em [0, maximo] por rejeição com máscara."""
        if maximo == 0:
            return 0
        mascara = maximo
        for s in (1, 2, 4, 8, 16):
            mascara |= mascara >> s
        while True:
            v = self._uint32() & mascara
            if v <= maximo:
                return v

    def shuffle(self, arr: np.ndarray) -> None:
        for i in range(len(arr) - 1, 0, -1):
            j = self._intervalo(i)
            arr[i], arr[j] = arr[j], arr[i]

    def permutation(self, x) -> np.ndarray:
        arr = np.arange(x) if isinstance(x, (int, np.integer)) else np.array(x)
        self.shuffle(arr)
        return arr

    def choice_sem_reposicao(self, pop: np.ndarray, size: int) -> np.ndarray:
        return pop[self.permutation(len(pop))[:size]]


def _approximate_mode(class_counts: np.ndarray, n_draws: int, rng: RandomStateLegado) -> np.ndarray:
    continuous = class_counts / class_counts.sum() * n_draws
    floored = np.floor(continuous)
    need_to_add = int(n_draws - floored.sum())
    if need_to_add > 0:
        remainder = continuous - floored
        for value in np.sort(np.unique(remainder))[::-1]:
            (inds,) = np.where(remainder == value)
            add_now = min(len(inds), need_to_add)
            inds = rng.choice_sem_reposicao(inds, add_now)
            floored[inds] += 1
            need_to_add -= add_now
            if need_to_add == 0:
                break
    return floored.astype(int)


def train_test_split_estratificado(y: np.ndarray, test_size: float = 0.2, random_state: int = 42):
    """Índices (treino, teste) idênticos a `train_test_split(..., stratify=y, random_state=...)`."""
    n = len(y)
    n_test = math.ceil(test_size * n)
    n_train = n - n_test
    _, y_idx = np.unique(y, return_inverse=True)
    class_counts = np.bincount(y_idx)
    class_indices = np.split(np.argsort(y_idx, kind="mergesort"), np.cumsum(class_counts)[:-1])

    rng = RandomStateLegado(random_state)
    n_i = _approximate_mode(class_counts, n_train, rng)
    t_i = _approximate_mode(class_counts - n_i, n_test, rng)
    treino, teste = [], []
    for i in range(len(class_counts)):
        perm = class_indices[i].take(rng.permutation(int(class_counts[i])), mode="clip")
        treino.extend(perm[: n_i[i]])
        teste.extend(perm[n_i[i] : n_i[i] + t_i[i]])
    return rng.permutation(treino), rng.permutation(teste)


# ---------------------------------------------------------------------------
# Regressão logística
# ---------------------------------------------------------------------------
def _sigmoide(z: np.ndarray) -> np.ndarray:
    return 1 / (1 + np.exp(-z))


def _newton(X: np.ndarray, y: np.ndarray, peso: np.ndarray, l2: float, iters: int = 100):
    """Minimiza Σ peso·logloss + (l2/2)·‖coef‖² (intercepto sem penalização). X já com coluna de 1s na posição 0."""
    beta = np.zeros(X.shape[1])
    pen = np.full(X.shape[1], l2)
    pen[0] = 0.0
    for _ in range(iters):
        p = _sigmoide(X @ beta)
        grad = X.T @ (peso * (p - y)) + pen * beta
        hess = X.T @ (X * (peso * p * (1 - p))[:, None]) + np.diag(pen)
        passo = np.linalg.solve(hess, grad)
        beta -= passo
        if np.max(np.abs(passo)) < 1e-12:
            break
    return beta, hess


class RegressaoLogisticaBalanceada:
    """`make_pipeline(StandardScaler(), LogisticRegression(class_weight='balanced'))` (L2, C=1)."""

    def fit(self, X: np.ndarray, y: np.ndarray):
        self.media = X.mean(axis=0)
        self.desvio = X.std(axis=0)
        self.desvio[self.desvio == 0] = 1.0
        classes, contagem = np.unique(y, return_counts=True)
        peso_classe = len(y) / (len(classes) * contagem)
        peso = peso_classe[np.searchsorted(classes, y)]
        Z = np.column_stack([np.ones(len(X)), (X - self.media) / self.desvio])
        self.beta, _ = _newton(Z, y.astype(float), peso, l2=1.0)
        return self

    def predict_proba1(self, X: np.ndarray) -> np.ndarray:
        Z = np.column_stack([np.ones(len(X)), (X - self.media) / self.desvio])
        return _sigmoide(Z @ self.beta)


def odds_ratios(X: np.ndarray, y: np.ndarray, nomes: list[str]) -> list[dict]:
    """OR ajustado e IC 95% de Wald (regressão sem pesos e sem penalização, como o statsmodels do notebook)."""
    Z = np.column_stack([np.ones(len(X)), X])
    beta, hess = _newton(Z, y.astype(float), np.ones(len(y)), l2=0.0)
    se = np.sqrt(np.diag(np.linalg.inv(hess)))
    return [
        {"variavel": nome, "or": float(np.exp(b)), "ic_inf": float(np.exp(b - 1.96 * s)), "ic_sup": float(np.exp(b + 1.96 * s))}
        for nome, b, s in zip(nomes, beta[1:], se[1:])
    ]


# ---------------------------------------------------------------------------
# Métricas
# ---------------------------------------------------------------------------
def roc_auc(y: np.ndarray, score: np.ndarray) -> float:
    """AUC pela estatística de Mann-Whitney (empates contam 1/2), igual ao `roc_auc_score`."""
    ordem = np.argsort(score, kind="mergesort")
    s = score[ordem]
    postos = np.empty(len(s))
    i = 0
    while i < len(s):
        j = i
        while j + 1 < len(s) and s[j + 1] == s[i]:
            j += 1
        postos[i : j + 1] = (i + j) / 2 + 1
        i = j + 1
    r = np.empty(len(s))
    r[ordem] = postos
    n1 = int(y.sum())
    n0 = len(y) - n1
    return float((r[y == 1].sum() - n1 * (n1 + 1) / 2) / (n1 * n0))


def brier(y: np.ndarray, p: np.ndarray) -> float:
    return float(np.mean((p - y) ** 2))


def matriz_confusao(y: np.ndarray, pred: np.ndarray):
    tp = int(((pred == 1) & (y == 1)).sum())
    tn = int(((pred == 0) & (y == 0)).sum())
    fp = int(((pred == 1) & (y == 0)).sum())
    fn = int(((pred == 0) & (y == 1)).sum())
    return tn, fp, fn, tp
