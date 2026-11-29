# Leitura de placas veiculares por câmeras com OCR

A leitura automática de placas — também chamada ALPR ou ANPR — é uma cadeia de etapas: a câmera captura o veículo, o sistema localiza e recorta a placa, corrige sua inclinação e interpreta os caracteres. Um erro no início, como um recorte incompleto, pode contaminar todo o resultado. Além disso, basta um caractere errado para a placa completa deixar de corresponder ao registro correto.

## Principais dificuldades

**Imagem insuficiente ou degradada.** Poucos pixels na placa, distância, movimento do veículo, vibração da câmera, compressão de vídeo e desfoque apagam traços finos dos caracteres. Baixa iluminação, faróis, reflexos e exposição excessiva ou insuficiente reduzem o contraste. Chuva, neblina, neve, geada e sujeira podem prejudicar tanto a localização da placa quanto a leitura. Uma avaliação de três sistemas em seis conjuntos de dados observou que distorções simuladas de clima e ruído do sensor reduziram fortemente a acurácia; em algumas condições extremas, ela se aproximou de zero. O impacto variou entre modelos e conjuntos, portanto esse resultado não deve ser entendido como uma taxa universal de falha. [1] [2]

**Ângulo, perspectiva e oclusão.** A placa pode aparecer inclinada, vista de lado, parcialmente encoberta por outro veículo, engate, sujeira ou moldura, ou posicionada de modo diferente conforme o tipo de veículo. A perspectiva altera a forma aparente dos caracteres; a oclusão remove partes deles. A literatura aponta que esses fatores também aumentam o risco de falha na própria detecção e no recorte da placa, antes mesmo do OCR. [2] [3]

**Segmentação e variação dos padrões.** Em sistemas que primeiro separam cada símbolo, contraste irregular, limiares inadequados e caracteres muito próximos podem fazer dois caracteres grudarem, dividir um caractere em partes ou unir letras à borda da placa. Também há variações de país, fonte, cor, tamanho e geração de placas. Um modelo treinado em imagens limpas de um padrão pode perder desempenho em outro estado, câmera ou condição de captura. [2] [3]

**Diferença entre acerto por caractere e acerto da placa.** O sistema pode acertar a maioria das letras e ainda errar a sequência completa. Em um estudo de implantação em dois vídeos reais, o reconhecimento correto por caractere foi de 88,6%, enquanto 74% das placas foram lidas integralmente. Esses números descrevem aquele sistema e aqueles vídeos, não uma média de mercado. [3]

## Erros comuns ao identificar caracteres

O erro mais típico é a **substituição entre símbolos visualmente semelhantes**, sobretudo quando a imagem está pequena, borrada, inclinada ou com pouco contraste. Exemplos recorrentes na literatura incluem `O/0`, `I/1`, `B/8`, `S/5`, `Z/2`, `D/0` ou `D/O`, `3/8` e `6/8`. A lista não é universal: muda conforme a fonte e o padrão da placa, e o mesmo caractere pode ser confundido com pares diferentes em condições diferentes. [2] [4]

Também acontecem **omissões ou acréscimos**: o OCR deixa de ler um símbolo, repete um traço ou interpreta um parafuso, moldura ou reflexo como parte do texto. Quando a placa está mal recortada ou caracteres se tocam, a falha pode ser de localização ou segmentação, não apenas de classificação visual. [2]

No Brasil, a convivência de placas antigas e do padrão Mercosul reforça a importância de configurar o leitor para os formatos pertinentes. Serviços do Detran reconhecem, por exemplo, os formatos `ABC1234` e `ABC1D23`. A regra de formato pode ajudar a desempatar uma leitura ambígua, mas não deve ser usada para inventar um caractere que a imagem não sustenta. [5]

## Soluções mais eficazes

**Começar pela captura.** Posicionar e calibrar a câmera para reduzir o ângulo oblíquo e assegurar que a placa tenha pixels suficientes costuma ser mais importante do que tentar corrigir depois uma imagem sem detalhe. Ajustes de exposição e iluminação — inclusive infravermelho em aplicações noturnas — ajudam a estabilizar o contraste. A revisão técnica observa que o desempenho noturno ainda costuma ficar abaixo do diurno e destaca o uso de câmeras IR, além de melhores dados de treino para esse cenário. [2]

**Corrigir geometria e melhorar a imagem com cuidado.** Retificação de perspectiva e inclinação, redução de ruído, realce de contraste e limiarização adaptativa podem preparar a placa para leitura. A correção deve ser avaliada pelo resultado do OCR, não apenas por a imagem parecer mais nítida. Super-resolução pode ajudar quando há informação distribuída em vários quadros, mas não recupera com certeza detalhes que nunca foram capturados; erros ao alinhar quadros podem piorar a imagem. Em contextos de prova ou fiscalização, o original deve ser preservado e qualquer versão aprimorada tratada como apoio, não como evidência visual independente. [2] [6] [7]

**Treinar para o cenário real e para os pares confundíveis.** O conjunto de treinamento precisa representar placas locais, modelos de câmera, distâncias, ângulos, noite, chuva, blur, compressão e oclusões. Aumentação de dados pode simular parte dessas variações, mas precisa ser complementada por imagens reais. Também é importante incluir exemplos suficientes de caracteres semelhantes e testar em câmeras e locais que não foram usados no treino, para revelar mudanças de domínio. Estudos recentes relacionam confusões como `D/0` e `5/S` a blur, baixa resolução e amostras desequilibradas, e recomendam aumentar a diversidade de exemplos desses caracteres. [2] [4]

**Evitar depender de cortes rígidos por caractere.** Reconhecedores de sequência, como redes que leem a placa inteira e decodificam a sequência, reduzem erros causados por segmentação manual de cada símbolo. Modelos como LPRNet usam contexto entre caracteres; módulos de transformação espacial podem corrigir inclinação antes do reconhecimento. Não eliminam erros de imagem nem substituem treinamento representativo, mas tratam diretamente duas fontes comuns de falha. [4]

**Combinar quadros e controlar a confiança.** Em vídeo, rastrear a mesma placa e combinar leituras de vários quadros por votação ponderada pode compensar um quadro ruim. No estudo citado, a leitura integral em um dos vídeos passou de 29% com um quadro para 69% usando até 35 quadros; em outro resultado do mesmo trabalho, a votação elevou a taxa total de placas corretas de 53% em imagens estáticas para 74% nos vídeos. O ganho depende de haver quadros úteis e de associá-los corretamente ao mesmo veículo. [3] [6]

Por fim, o sistema deve guardar a imagem original, apresentar um nível de confiança e encaminhar leituras ambíguas para nova captura ou conferência humana, em vez de forçar uma resposta. A avaliação deve separar detecção da placa, acerto por caractere e acerto exato da sequência, além de testar vídeo real sob diferentes condições. Assim é possível identificar se a causa está na câmera, no recorte ou no OCR — e corrigir o componente adequado.

## Referências

[1]: https://library.imaging.org/jist/articles/68/6/060401 "Performance of Automatic License Plate Recognition Systems on Distorted Images"
[2]: https://orca.cardiff.ac.uk/id/eprint/147059/1/Automated_License_Plate_Recognition_A_Survey_on_Methods_and_Techniques.pdf "Automated License Plate Recognition: A Survey on Methods and Techniques"
[3]: https://pmc.ncbi.nlm.nih.gov/articles/PMC9966104/ "A Multi-Stage Deep-Learning-Based Vehicle and License Plate Recognition System with Real-Time Edge Inference"
[4]: https://www.nature.com/articles/s41598-025-18311-4 "License plate recognition system for complex scenarios based on improved YOLOv5s and LPRNet"
[5]: https://portal.pi.gov.br/detran/emissao-de-licenciamento/ "Detran-PI: Emissão de Licenciamento"
[6]: https://www.sciencedirect.com/science/article/pii/S2666281720303899 "Perspective registration and multi-frame super-resolution of license plates in surveillance videos"
[7]: https://www.mdpi.com/2227-7390/13/10/1673 "A Deep Learning Framework of Super Resolution for License Plate Recognition in Surveillance System"
