# CryptoOperation 登记

> ZerOS Cryptographic Operations Protocol（ZCR1）。未列编号保留。见[正文](./ZCR1.md)。

|编号|名称|参数与结果|
|---:|---|---|
|<a id="n1"></a>1|`x25519`|scalar point -> secret|
|<a id="n2"></a>2|`aesGcmSeal`|key iv aad plain -> cipher tag|
|<a id="n3"></a>3|`aesGcmOpen`|key iv aad cipher tag -> plain|
|<a id="n4"></a>4|`hmacSha256`|key data -> mac|
|<a id="n5"></a>5|`sha256`|message -> digest|
|<a id="n10"></a>10|`rsaPkcs1Sha256`|spki signature message -> 01|
|<a id="n11"></a>11|`rsaPkcs1Sha384`|spki signature message -> 01|
|<a id="n12"></a>12|`rsaPkcs1Sha512`|spki signature message -> 01|
|<a id="n13"></a>13|`rsaPssSha256`|spki signature message -> 01|
|<a id="n14"></a>14|`rsaPssSha384`|spki signature message -> 01|
|<a id="n15"></a>15|`rsaPssSha512`|spki signature message -> 01|
|<a id="n16"></a>16|`ecdsaP256Sha256`|spki signature message -> 01|
|<a id="n17"></a>17|`ecdsaP256Sha384`|spki signature message -> 01|
|<a id="n18"></a>18|`ecdsaP256Sha512`|spki signature message -> 01|
|<a id="n19"></a>19|`ecdsaP384Sha256`|spki signature message -> 01|
|<a id="n20"></a>20|`ecdsaP384Sha384`|spki signature message -> 01|
|<a id="n21"></a>21|`ecdsaP384Sha512`|spki signature message -> 01|
