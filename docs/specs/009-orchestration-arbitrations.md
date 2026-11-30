# Arbitrages V1 de l’orchestration proactive

Les décisions ci-dessous priment sur les autres spécifications en cas de divergence.

- Une tâche active est conservée jusqu’à sa résolution. Les tâches terminées,
  échouées ou annulées et les journaux techniques sont conservés 30 jours.
- Les preuves publiées ou intégrées aux connaissances sont conservées de manière
  permanente, indépendamment de la durée de vie des tâches. Les preuves rejetées
  ou inutilisées sont conservées 30 jours.
- Les rapports d’agents sont conservés de manière permanente ; leur propriétaire
  peut les supprimer manuellement.
- Le nouvel enrichissement de sources de 003 est désactivé par défaut et activable
  par agent. Le comportement de l’enrichissement préexistant reste inchangé.
- La V1 inclut la provenance, l’historique des décisions et les rapports associés
  aux agents et publications. Le vote, la réputation, l’évaluation collective
  avancée, les contributions avancées et l’enrichissement avancé du graphe sont
  hors périmètre.
- L’ordre manuel suit 008 : le scheduler attribue un créneau, puis une tâche
  éligible est sélectionnée selon l’ordre manuel du propriétaire.
