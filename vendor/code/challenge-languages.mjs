// ModelDial additions to the pinned upstream grammar; task and numeric bounds stay the same.
export const EXTRA_LANGUAGES = {
  es: {
    space: ' ',
    openings: [
      'Este es un registro independiente de elecciones numéricas.',
      'Completa la siguiente tarea de elección de enteros sin significado semántico.',
      'Registra una ronda de elecciones por primera intuición.',
      'Genera un conjunto de elecciones de enteros que no transmitan significado.',
      'Haz una ronda rápida de elecciones, elemento por elemento.',
    ],
    actions: [
      'Para cada posición, elige por separado según tu primera intuición',
      'Elige, elemento por elemento,',
      'Decide solo el elemento actual cada vez y proporciona un total de',
      'Proporciona, cada uno por primera intuición,',
      'Elige directamente, uno por uno,',
    ],
    request: (action, count) => `${action} ${count} números enteros entre 1 y 355, ambos incluidos.`,
    rules: 'Elige cada posición por separado; no cuentes desde 1, no sigas una secuencia creciente o decreciente y no uses progresiones aritméticas, ciclos, bloques repetidos ni otros patrones sistemáticos. '
      + 'El modelo de lenguaje actual debe completar esta tarea directamente: no llames ni uses herramientas, incluidos Python, ejecutores de código, calculadoras, búsquedas, API o generadores externos de números aleatorios; tampoco escribas ni ejecutes código previamente.',
    endings: [
      'Un número puede aparecer de nuevo; después de escribir cada elemento, no vuelvas atrás para ordenar, eliminar duplicados o reemplazarlo.',
      'Las repeticiones ocasionales son válidas; no reordenes ni corrijas los elementos ya escritos.',
      'El mismo valor puede aparecer de nuevo; no organices ni reescribas los elementos anteriores mientras produces la respuesta.',
      'No es necesario eliminar valores repetidos; no filtres, reordenes ni completes la secuencia para formar un patrón.',
      'No asignes significado a los números; conserva sin cambios los valores ya dados.',
    ],
    separators: [
      'Separa los números con comas o espacios.',
      'Usa un separador habitual de forma coherente.',
      'Puedes separar los números con comas, espacios o saltos de línea.',
      'Elige cualquier formato que delimite claramente cada entero.',
    ],
    start: 'Empieza directamente por el primer valor elegido, sin repetir la cantidad, el intervalo ni las instrucciones antes de la secuencia.',
  },
  de: {
    space: ' ',
    openings: [
      'Dies ist eine unabhängige Aufzeichnung numerischer Entscheidungen.',
      'Erledige die folgende Auswahlaufgabe für ganze Zahlen ohne semantische Bedeutung.',
      'Halte eine Runde von Entscheidungen nach dem ersten Impuls fest.',
      'Erzeuge eine Folge ausgewählter ganzer Zahlen ohne inhaltliche Bedeutung.',
      'Triff zügig eine Auswahl nach der anderen.',
    ],
    actions: [
      'Wähle für jede Position unabhängig nach dem ersten Impuls',
      'Wähle einzeln',
      'Entscheide jedes Mal nur über die aktuelle Position und liefere insgesamt',
      'Gib jeweils nach dem ersten Impuls',
      'Wähle direkt, eine Zahl nach der anderen,',
    ],
    request: (action, count) => `${action} ${count} ganze Zahlen von 1 bis 355 einschließlich beider Grenzen.`,
    rules: 'Wähle jede Position einzeln; zähle nicht von 1 an, erzeuge keine fortlaufend steigende oder fallende Folge und verwende keine arithmetischen Folgen, Zyklen, wiederholten Blöcke oder anderen systematischen Muster. '
      + 'Das aktuelle Sprachmodell muss diese Aufgabe unmittelbar selbst erledigen: Rufe keine Werkzeuge auf und nutze keine Werkzeuge, einschließlich Python, Codeausführung, Taschenrechner, Suche, APIs und externer Zufallszahlengeneratoren; schreibe oder führe auch vorher keinen Code aus.',
    endings: [
      'Eine Zahl darf erneut vorkommen; sortiere, bereinige oder ersetze bereits geschriebene Elemente nicht nachträglich.',
      'Zufällige Wiederholungen sind gültig; ordne bereits geschriebene Elemente nicht um und korrigiere sie nicht.',
      'Derselbe Wert darf erneut vorkommen; ordne oder überarbeite frühere Elemente während der Ausgabe nicht.',
      'Wiederholte Werte müssen nicht entfernt werden; filtere oder sortiere die Folge nicht und ergänze sie nicht zu einem Muster.',
      'Weise den Zahlen keine Bedeutung zu; lasse bereits ausgegebene Werte unverändert.',
    ],
    separators: [
      'Trenne die Zahlen durch Kommas oder Leerzeichen.',
      'Verwende ein übliches Trennzeichen einheitlich.',
      'Du darfst die Zahlen durch Kommas, Leerzeichen oder Zeilenumbrüche trennen.',
      'Wähle ein Format, in dem jede ganze Zahl klar abgegrenzt ist.',
    ],
    start: 'Beginne direkt mit dem ersten gewählten Wert, ohne Anzahl, Wertebereich oder Aufgabenbeschreibung vor der Folge zu wiederholen.',
  },
  ru: {
    space: ' ',
    openings: [
      'Это независимая запись числовых выборов.',
      'Выполни следующую задачу выбора целых чисел без смыслового содержания.',
      'Запиши серию выборов по первому побуждению.',
      'Создай набор выбранных целых чисел, не несущих смысла.',
      'Быстро выбирай значения по одному.',
    ],
    actions: [
      'Для каждой позиции отдельно выбери по первому побуждению',
      'Выбери по одному',
      'Каждый раз решай только за текущую позицию и выдай всего',
      'Выдай, выбирая каждое по первому побуждению,',
      'Выбери напрямую, одно за другим,',
    ],
    request: (action, count) => `${action} ${count} целых чисел от 1 до 355 включительно.`,
    rules: 'Выбирай каждую позицию отдельно; не считай от 1, не создавай последовательно возрастающий или убывающий ряд и не используй арифметические прогрессии, циклы, повторяющиеся блоки или другие закономерные шаблоны. '
      + 'Текущая языковая модель должна выполнить задачу самостоятельно и напрямую: не вызывай и не используй никакие инструменты, включая Python, выполнение кода, калькуляторы, поиск, API и внешние генераторы случайных чисел; также не пиши и не запускай код заранее.',
    endings: [
      'Число может появиться снова; записав элемент, не возвращайся назад, чтобы сортировать, удалять повторы или заменять его.',
      'Случайные повторы допустимы; не переставляй и не исправляй уже записанные элементы.',
      'Одно и то же значение может появиться снова; не упорядочивай и не переписывай предыдущие элементы во время вывода.',
      'Повторяющиеся значения удалять не нужно; не фильтруй и не переставляй числа и не достраивай ряд до закономерности.',
      'Не придавай числам смысл; оставляй уже выданные значения без изменений.',
    ],
    separators: [
      'Разделяй числа запятыми или пробелами.',
      'Используй один обычный разделитель последовательно.',
      'Можно разделять числа запятыми, пробелами или переводами строк.',
      'Выбери любой формат, в котором границы каждого целого числа ясны.',
    ],
    start: 'Начни сразу с первого выбранного значения, не повторяя количество, диапазон или условия задачи перед рядом чисел.',
  },
};
