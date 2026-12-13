# Draw 登记

> 所属协议：ZerOS GPU Protocol（ZGP2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./DrawIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`clear`|dst,rgba ; 整面填充|
|<a id="n2"></a>2|`fill`|dst,x,y,w,h,rgba ; 矩形覆盖|
|<a id="n3"></a>3|`blit`|dst,x,y,src,sx,sy,w,h ; 相同格式矩形复制，重叠如快照|
|<a id="n4"></a>4|`blend`|dst,x,y,src,sx,sy,w,h ; 预乘源覆盖目标|
|<a id="n5"></a>5|`compose`|dst,list,count ; 以缓冲内 count 个 (src,x,y,sx,sy,w,h) 依序 blend|
|<a id="n6"></a>6|`glyphs`|dst,atlas,list,count,rgba ; 每条 (x,y,sx,sy,w,h)，A8 覆盖率调制颜色后 blend|
|<a id="n7"></a>7|`triangles`|dst,vertices,indices,count,texture,depth ; 索引三角形，贴图及深度句柄零表示不用|
|<a id="n8"></a>8|`dispatch`|dst,left,right,n,op ; n 个 u32 元素逐项计算|
|<a id="n9"></a>9|`reduce`|dst,src,n,op ; 非空 u32 数组归约为一个字|
|<a id="n10"></a>10|`copy`|dst,offset,src,start,length ; 缓冲区字节复制，重叠如快照|
