---
name: Vivier de nouveaux contacts
description: Règles métier validées par l'utilisateur pour la qualification progressive des nouvelles collectes (vivier d'acquisition).
---

L'utilisateur collecte chaque année des dizaines à centaines de milliers de nouveaux emails (co-enregistrement, concours) sans segmentation d'intérêt.

Règles métier validées par l'utilisateur (2026-12-10) :
- **Isolation :** contacts du vivier exclus de tous les segments et campagnes ordinaires tant qu'ils ne sont pas qualifiés ; une seule fiche canonique par email (réimporter ne réinitialise jamais un état ni ne contourne aucune exclusion).
- **Injection en campagne :** activation manuelle par campagne, part par défaut à 1 % de l'audience principale (sans plafond fixe imposé et sans plafond journalier global), réservation atomique entre campagnes simultanées.
- **Cadence et limites par contact :** max 2 envois sur 7 jours glissants avec un écart minimal de 72 h entre deux envois ; max 1 envoi par marque ; 10 envois max pour un non-ouvreur, étendu à 20 envois max s'il devient ouvreur (ouvertures hors IP bots/plaintes connues) ; fenêtre maximale de 120 jours à compter du premier envoi vivier ; sortie en statut épuisé/non qualifié à la limite sans rejoindre la base active.
- **Qualification et sorties :** qualification uniquement sur un clic (hors contacts détectés sur IP scanners/plaintes) → sortie du vivier et entrée en base générale avec le tag de la marque cliquée ; sortie définitive immédiate sur désabonnement, plainte, hard bounce ou marquage DEL.
- **Sources / lots :** suivi des stats par source avec bouton manuel de pause/reprise, sans mise en pause automatique.

**Why:** Qualifier progressivement les nouvelles collectes sans les envoyer en masse sur une offre arbitraire et sans dégrader la base existante, la délivrabilité, la pression marketing ou les files d'attente.

**How to apply:** Respecter exactement ces seuils et garde-fous lors de l'implémentation du vivier, en conservant le moteur d'envoi, le tracking et la pression marketing existants.
